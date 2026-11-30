import {
  applyLogContextHeaders as applyLogContextHeader,
  applyTraceHeaders as applyTraceHeader
} from '@defra/forms-common'
import { getAvailableLanguages } from '@defra/forms-engine-plugin'
import { isAllowCopyEnabled } from '@defra/forms-model'
import Boom from '@hapi/boom'

import { config } from '~/src/config/index.js'
import {
  EN_GB,
  HTTP_NOT_FOUND,
  SIGN_IN_PATH,
  SessionKeys
} from '~/src/server/constants.js'
import { getInflightSessionKey } from '~/src/server/routes/save-and-exit-helper.js'
import { getFormMetadataWithoutGuard } from '~/src/server/services/formMetadataGuards.js'

/**
 * Returns a set of headers to use in an HTTP request, merging them with any existing headers in options.
 * @param {Record<string, string> | undefined} [existingHeaders] - Optional existing headers to merge with the tracing headers.
 * @param {string} [header] - The tracing header name to use.
 * @returns {Record<string, string> | undefined} The merged headers, or undefined if no tracing header is available.
 */
export function applyTraceHeaders(
  existingHeaders,
  header = config.get('tracing').header
) {
  return applyTraceHeader(existingHeaders, header)
}

/**
 * The origins of the forms services the runner calls. The session ID and form
 * reference number are only sent to these, never to a service outside forms.
 * @type {Set<string>}
 */
const formsServiceOrigins = new Set(
  [config.get('managerUrl'), config.get('submissionUrl')]
    .filter((serviceUrl) => serviceUrl && URL.canParse(serviceUrl))
    .map((serviceUrl) => new URL(serviceUrl).origin)
)

/**
 * Adds the session ID and form reference number of the current log context to
 * the headers of an outbound HTTP request, when the request is to another
 * forms service
 * @param {string} url - the URL of the request
 * @param {Record<string, string> | undefined} [existingHeaders] - the existing headers
 * @returns {Record<string, string> | undefined}
 */
export function applyLogContextHeaders(url, existingHeaders) {
  const origin = URL.canParse(url) ? new URL(url).origin : undefined

  if (!origin || !formsServiceOrigins.has(origin)) {
    return existingHeaders
  }

  return applyLogContextHeader(existingHeaders)
}

/**
 * The URL to return the browser to, on the host the request arrived on. CDP
 * forwards the requested host, so a citizen who starts on the internal domain
 * is sent back there. The scheme follows the environment, because CDP
 * terminates TLS and the request arrives as http; the host comes from the
 * request. The provider registers each result and refuses one it does not
 * hold, so the provider is the single allowlist.
 * @param {string} host - the request host, from request.info.host
 * @param {string} path - the path to return to, such as the callback path
 * @returns {string} the redirect URL
 */
export function browserRedirectUri(host, path) {
  const scheme = config.get('isProduction') ? 'https' : 'http'

  return `${scheme}://${host}${path}`
}

/**
 * @param {string} formId - the source form id (not the feedback form id)
 * @returns {{ feedbackLink: string }}
 */
export function getFeedbackFormLink(formId) {
  return { feedbackLink: `/form/feedback?formId=${formId}` }
}

/**
 * @param { RequestQuery | undefined } query - the request query parameters
 * @param {Yar} [yar] - the yar instance from the request
 * @returns {string} - the resolved language code
 */
export function resolveLanguage(query, yar) {
  const defaultLang = EN_GB

  query ??= {}

  // yar.id is only set once yar's session has been initialised (onPreAuth),
  // so calling yar.get/set beforehand (e.g. for a 404 raised pre-routing)
  // would throw as its internal store is still null
  const sessionReady = yar && Boolean(yar.id)

  if (sessionReady && 'language' in query) {
    yar.set('language', query.language)
  }

  return (sessionReady ? yar.get('language') : null) ?? defaultLang
}

/**
 * Determine if the specified language has any translations available
 * @param {string} language
 * @param { FormDefinition | undefined } definition
 */
export function isLanguageSupported(language, definition) {
  // @ts-expect-error - dynamic language lookup
  return definition?.metadata?.translations?.[language] !== undefined
}

/**
 * Get a list of all languages supported by the system.
 * Primarily for pages that are not form-specific e.g. error pages
 */
export function getAllLanguages() {
  // Passing metadata that contains a Welsh translation construct will
  // cause both English and Welsh to be returned
  return getAvailableLanguages(
    /** @type {FormDefinition} */ (
      /** @type {unknown} */
      ({ metadata: { translations: { cy: {} } } })
    )
  )
}

/**
 * An origin to resolve candidate paths against. `new URL` needs a base to
 * resolve a path, and this one is on the reserved `.invalid` TLD so it names
 * no real host. It is only used for the comparison below and is dropped from
 * the returned value.
 */
const LOCAL_ORIGIN = 'https://runner.invalid'

/**
 * The path (pathname and search) a value resolves to when it stays inside
 * this service, or null. The returned value comes from the URL parser, so it
 * is already escaped for use in a Location header.
 *
 * The final check is on the resolved path, not the input. A dot segment
 * resolves inside the origin, so `/.//host` has one leading slash and keeps
 * the local origin, but resolves to the path `//host`. Browsers read that as
 * protocol-relative and go to `host`.
 * @param {string} [value]
 * @returns {string | null}
 */
export function localReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    return null
  }

  try {
    const url = new URL(value, LOCAL_ORIGIN)

    if (url.origin !== LOCAL_ORIGIN) {
      return null
    }

    const path = `${url.pathname}${url.search}`

    return path.startsWith('//') ? null : path
  } catch {
    return null
  }
}

/**
 * The form path starting values that a sign in can return to.
 * A preview path names its state before the slug, and a path the
 * sign in sends through the homepage check starts with `/auth/via-homepage`.
 */
const FORM_SLUG_PATH_PREFIXES = [
  '/auth/via-homepage/form',
  '/form',
  '/homepage',
  '/save-and-exit'
]

const SLUG_POSITION_WITH_PREVIEW = 3
const SLUG_POSITION_WITHOUT_PREVIEW = 1

/**
 * The slug of the form a path belongs to, or undefined when the path is not
 * a form path. The slug is used to lookup the form title, so it can be sentto the
 * provider in order that the security code email can include the form name in the content.
 * @param {string} path - a local path, as `localReturnPath` returns
 * @returns {string | undefined}
 */
export function formSlugFromPath(path) {
  const found = FORM_SLUG_PATH_PREFIXES.find(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  )
  if (!found) {
    return undefined
  }
  const subPath = path.slice(found.length).split(/[?#]/)[0]
  const parts = subPath.split('/')
  if (subPath.startsWith('/preview/')) {
    return parts[SLUG_POSITION_WITH_PREVIEW] // the slug is the fourth segment
  }
  return parts[SLUG_POSITION_WITHOUT_PREVIEW] // the slug is the second segment
}

/**
 * Sign-in URL that returns to `path` afterwards. The sign-in route validates
 * `returnUrl` with `localReturnPath`, so `path` must be local.
 * @param {string} path
 * @returns {string}
 */
export function signInUrl(path) {
  return `${SIGN_IN_PATH}?returnUrl=${encodeURIComponent(path)}`
}

/**
 * Returns true if the form definition requires the user to be authenticated, false otherwise
 * @param {FormDefinition} def
 * @returns {boolean}
 */
export function formRequiresAuthentication(def) {
  return isAllowCopyEnabled(def)
}

/**
 * Add form to in-flight list until fully saved in DB.
 * In-flight list is per slug and status, so that the user only sees in-flight forms
 * relevant to the homepage path they are on
 * @param {Yar} yar
 * @param {string} slug
 * @param {FormStatus | undefined} previewStatus
 * @param {Record<string, unknown>} cachedState
 */
export function addToInflightList(yar, slug, previewStatus, cachedState) {
  const sessionKey = getInflightSessionKey(slug, previewStatus)
  const inflights =
    /** @type {string[] | undefined} */ (yar.get(sessionKey)) ?? []
  const refNum = /** @type {string} */ (
    cachedState[SessionKeys.REFERENCE_NUMBER]
  )
  inflights.push(refNum)
  yar.set(sessionKey, inflights)
}

/**
 * Gets the metadata of a form if it exists, otherwise returns undefined.
 * @param { string | undefined } slug
 * @returns {Promise<FormMetadata | undefined>}
 */
export async function getFormMetadataIfExists(slug) {
  if (!slug) {
    return undefined
  }
  try {
    return await getFormMetadataWithoutGuard(slug)
  } catch (err) {
    if (
      err instanceof Error &&
      Boom.isBoom(err) &&
      err.output.statusCode === HTTP_NOT_FOUND
    ) {
      return undefined
    }
    throw err
  }
}

/**
 * @import { RequestQuery } from '@hapi/hapi'
 * @import { Yar } from '@hapi/yar'
 * @import { FormDefinition, FormMetadata, FormStatus } from '@defra/forms-model'
 */
