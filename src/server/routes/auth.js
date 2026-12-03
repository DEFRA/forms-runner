import { setUserId } from '@defra/forms-common'
import {
  checkFormStatus,
  getCacheService
} from '@defra/forms-engine-plugin/engine/helpers.js'
import { stateSchema } from '@defra/forms-engine-plugin/schema.js'
import { FormStatus, getErrorMessage, slugSchema } from '@defra/forms-model'
import Boom from '@hapi/boom'
import * as Bourne from '@hapi/bourne'
import { StatusCodes } from 'http-status-codes'
import Joi from 'joi'
import * as client from 'openid-client'

import { config } from '~/src/config/index.js'
import { SignInOutcome } from '~/src/server/auth/SignInOutcome.js'
import {
  clearIdentity,
  clearSignInTransaction,
  getSignInTransaction,
  getTokens,
  setIdentity,
  setSignInTransaction,
  setTokens
} from '~/src/server/auth/accountSession.js'
import {
  recordLogout,
  verifyLogoutToken
} from '~/src/server/auth/backchannelLogout.js'
import { CITIZEN_AUTH_ROUTE_OPTIONS } from '~/src/server/auth/route-options.js'
import { signInEvent } from '~/src/server/auth/signInEvent.js'
import { revokeRefreshToken } from '~/src/server/auth/tokenRevocation.js'
import { logger } from '~/src/server/common/helpers/logging/logger.js'
import {
  BACKCHANNEL_LOGOUT_PATH,
  CALLBACK_PATH,
  CY,
  EN_GB,
  FORM_PREFIX,
  HOMEPAGE_PREFIX,
  INITIATE_SIGN_IN_PATH,
  PREVIEW_PATH_PREFIX,
  SIGNED_OUT_PATH,
  SIGN_IN_PATH,
  SIGN_OUT_PATH,
  VIA_HOMEPAGE_PATH
} from '~/src/server/constants.js'
import {
  checkSubmittedFormsAndLink,
  getLanguageAndTitle,
  getPathAndQuery
} from '~/src/server/helpers/auth-helper.js'
import { sessionNames } from '~/src/server/helpers/session-names.js'
import { t as runnerT } from '~/src/server/i18n/index.js'
import { returnUrlSchema } from '~/src/server/models/common.js'
import { getFormTranslator } from '~/src/server/routes/save-and-exit.js'
import { getFormMetadataWithoutGuard } from '~/src/server/services/formMetadataGuards.js'
import {
  browserRedirectUri,
  formSlugFromPath,
  getAllLanguages,
  resolveLanguage
} from '~/src/server/utils/utils.js'

/**
 * `offline_access` asks for a refresh token that outlives the provider
 * session (OpenID Connect Core, section 11)
 */
const SCOPES = 'openid email offline_access'

/**
 * The API a token is wanted for. It must be named on the authorization
 * request as well as the token request: asking only at the token endpoint
 * returns an opaque token and no error.
 */
const RESOURCE = config.get('oidc.submissionApiResource')

const ISSUER = config.get('oidc.issuer')
const ISSUER_ORIGIN = URL.parse(ISSUER)?.origin

/**
 * The provider must name itself. Only the configured issuer is accepted.
 */
const issuerSchema = Joi.string().valid(ISSUER)

/**
 * The `event.action` logged for the sign-in callback step
 */
const SIGN_IN_CALLBACK_ACTION = 'sign-in-callback'

/**
 * The provider page to open after sign in. It is a full URL, so it must be
 * on the issuer's origin.
 */
const targetLinkUriSchema = Joi.string().custom((value, helpers) => {
  const origin = URL.parse(value)?.origin

  // A value that is not a full URL has no origin
  if (!origin || origin !== ISSUER_ORIGIN) {
    return helpers.error('any.invalid')
  }

  return value
})

/**
 * The error the provider sends to the callback when the sign-in expired
 * before the citizen finished it (OpenID Connect Core, section 3.1.2.6)
 */
const SIGN_IN_EXPIRED_ERROR = 'login_required'

/**
 * The authentication method the provider puts in the `amr` claim of the ID
 * token when the citizen signed in through account recovery, which changes
 * the email address of the account. It is agreed with forms-identity-ui.
 */
const ACCOUNT_RECOVERY_METHOD = 'recovery'

/**
 * Whether the sign-in went through account recovery. The claim comes from
 * the ID token, which the provider signs, so the citizen cannot add it. This
 * service always asks for a new login (`prompt=login`), so the claim is about
 * this sign-in and not an earlier one.
 * @param {unknown} amr - the `amr` claim of the ID token
 */
function isAccountRecovery(amr) {
  return Array.isArray(amr) && amr.includes(ACCOUNT_RECOVERY_METHOD)
}

const signOutStateSchema = Joi.object({
  slug: slugSchema,
  previewMode: stateSchema.optional(),
  returnUrl: returnUrlSchema.required()
})

/**
 * Parses and validates the state that sign-out sent. A user can change the
 * state, so it is validated again when it comes back. Bourne rejects a
 * `__proto__` or `constructor.prototype` key, so that a changed state cannot
 * reach an object's prototype.
 * @param {string} [state]
 * @returns {{ slug: string, previewMode?: string, returnUrl: string } | undefined}
 */
function parseAndValidateSignOutState(state) {
  let parsed

  try {
    parsed = Bourne.parse(String(state))
  } catch {
    return undefined
  }

  const { error, value } = signOutStateSchema.validate(parsed)

  return error ? undefined : value
}

/**
 * Returns the session's sign-in transaction when the callback belongs to it.
 * `state` is the random value sign in generated and the provider sends back.
 * It matches the one in this session when the callback belongs to this
 * session's sign in. The transaction is read but not cleared, so a callback
 * that does not match leaves it for the one that does.
 * @param {Yar} yar
 * @param {string} [state] - the state the provider sent back
 * @returns {SignInTransaction}
 */
function getMatchingSignInTransaction(yar, state) {
  const transaction = getSignInTransaction(yar)

  if (!transaction || transaction.state !== state) {
    logger.warn(
      signInEvent(
        SIGN_IN_CALLBACK_ACTION,
        SignInOutcome.Failure,
        transaction ? 'stateMismatch' : 'noTransactionInSession'
      ),
      '[signInRejected] Callback did not match a sign-in this session started'
    )

    throw Boom.forbidden('Sign in could not be completed')
  }

  return transaction
}

/**
 * Exchanges the authorization code in the callback for tokens.
 *
 * The token request must repeat the exact redirect URI the sign-in request
 * sent. That URI varies with the host the sign in started on, so it is read
 * from the transaction rather than from the callback request, whose host and
 * scheme a proxy may have changed. Only the query string, which holds the code
 * and the state, is taken from the request.
 * @param {client.Configuration} oidcConfig
 * @param {SignInTransaction} transaction
 * @param {string} search - the callback request's query string
 * @returns {Promise<SignInTokens>}
 */
function exchangeAuthorizationCode(oidcConfig, transaction, search) {
  const callbackUrl = new URL(transaction.redirectUri)
  callbackUrl.search = search

  return client.authorizationCodeGrant(
    oidcConfig,
    callbackUrl,
    {
      pkceCodeVerifier: transaction.codeVerifier,
      expectedState: transaction.state,
      expectedNonce: transaction.nonce
    },
    { resource: RESOURCE }
  )
}

/**
 * Checks that the token response carries everything the session needs, then
 * stores the citizen's identity and tokens in the session.
 * @param {Yar} yar
 * @param {SignInTokens} tokens
 * @returns {{ claims: client.IDToken, email: string }} the ID token claims and
 *   the email address that was stored
 */
function storeSignIn(yar, tokens) {
  const claims = tokens.claims()

  if (!claims) {
    throw new Error('Token response carried no ID token claims')
  }

  // A token bound to a resource cannot reach the userinfo endpoint, so the
  // provider puts the scope's claims in the ID token instead.
  const email = /** @type {string | undefined} */ (claims.email)

  if (!email || !tokens.id_token) {
    throw new Error('Provider did not return an email or ID token')
  }

  // The expiry is worked out from `expires_in` rather than from the access
  // token's `exp` claim. The token is issued for forms-submission-api, so this
  // service neither reads nor validates it.
  if (
    !tokens.access_token ||
    !tokens.refresh_token ||
    tokens.expires_in === undefined
  ) {
    throw new Error(
      'Provider did not return an access token, refresh token or expiry'
    )
  }

  setIdentity(yar, {
    iss: claims.iss,
    sub: claims.sub,
    email,
    ...(typeof claims.sid === 'string' && { sid: claims.sid })
  })
  setUserId(claims.sub)

  setTokens(yar, {
    accessToken: tokens.access_token,
    accessTokenExpiresAt: Date.now() + tokens.expires_in * 1000,
    refreshToken: tokens.refresh_token,
    idToken: tokens.id_token
  })

  return { claims, email }
}

/**
 * When the sign in went through account recovery, which changes the email
 * address of the account, queues a notice of the new address. The next page
 * the citizen sees shows it once in a success banner, wherever the sign in
 * returns them to (see src/server/plugins/emailChangedNotification.js).
 * @param {Pick<Request, 'query' | 'yar'>} request
 * @param {client.IDToken} claims
 * @param {string} email - the account's email address after the sign in
 */
function notifyIfEmailChanged(request, claims, email) {
  if (!isAccountRecovery(claims.amr)) {
    return
  }

  request.yar.flash(
    sessionNames.emailChangedNotification,
    runnerT(
      'signIn.emailChanged',
      resolveLanguage(request.query, request.yar),
      { email }
    )
  )
}

/**
 * Ends the citizen's sign-in. The refresh token is revoked at the provider
 * before the session forgets it, so that no copy of it still works.
 * @param {Pick<Request, 'server' | 'yar'>} request
 */
async function endSignIn(request) {
  const refreshToken = getTokens(request.yar)?.refreshToken

  if (refreshToken) {
    await revokeRefreshToken(request, refreshToken)
  }

  clearIdentity(request.yar)
}

/**
 * Ends the sign-in, and then the whole session. The form's answers are kept
 * apart from the session, under a key made from the session id, so they are
 * dropped first, while the session still has the id that names them. The
 * reset then drops the session itself and gives the browser a new id.
 * @param {Pick<Request, 'server' | 'yar'>} request
 * @param {{ slug: string, previewMode?: string }} [form] - the form the
 *   citizen signed out of. A sign-out whose state is not valid names none, so
 *   only the session ends.
 */
async function endSession(request, form) {
  await endSignIn(request)

  if (form) {
    // The cache service builds the key from the route params, and this route
    // has none, so it is given the ones the form's own routes would have.
    const formRequest = /** @type {Request} */ (
      /** @type {unknown} */ ({
        yar: request.yar,
        params: { slug: form.slug, state: form.previewMode }
      })
    )

    await getCacheService(request.server).clearState(formRequest)
  }

  request.yar.reset()
}

/**
 * Starts a sign in at the provider. The callback finishes it and sends the
 * citizen to `returnUrl`.
 * @param {Pick<Request, 'server' | 'yar' | 'info' | 'query'>} request
 * @param {Pick<ResponseToolkit, 'redirect'>} h
 * @param {string} returnUrl - validated by the route that calls this
 */
async function startSignIn(request, h, returnUrl) {
  const oidcConfig = await request.server.app.oidc.getConfig()

  // A citizen who is signed in here can still be asked to sign in, because
  // the refresh token outlives the provider session. The ID token names them,
  // so the provider asks them only for a security code.
  const idToken = getTokens(request.yar)?.idToken

  const codeVerifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const nonce = client.randomNonce()

  // Return the citizen to the host they started on, so a sign in begun on the
  // internal domain comes back to it. The provider registers each callback and
  // refuses one it does not hold, so it is the single allowlist. The callback
  // repeats this exact URI at the token endpoint, so it is kept in the
  // transaction.
  const redirectUri = browserRedirectUri(request.info.host, CALLBACK_PATH)
  const formSlug = formSlugFromPath(returnUrl)

  const { language, formTitle } = await getLanguageAndTitle(request, formSlug)

  setSignInTransaction(request.yar, {
    state,
    nonce,
    codeVerifier,
    returnUrl,
    redirectUri
  })

  const authorizationUrl = await client.buildAuthorizationUrlWithPAR(
    oidcConfig,
    {
      redirect_uri: redirectUri,
      scope: SCOPES,
      resource: RESOURCE,
      state,
      nonce,
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: 'S256',
      ...(idToken && { id_token_hint: idToken }),
      // These parameters are sent securely server-to-server and a unique request_uri generated
      // that maps to the param values, so cannot be manipulated.
      // It's therefore safe to pass here using PAR (Pushed Authorization Request).
      ...(formTitle && { service_name: formTitle }),
      ui_locales: language,
      // `login` always require an OTP for new logins
      // `consent` lets the provider accept `offline_access` (OpenID Connect
      // Core, section 11).
      prompt: 'login consent'
    }
  )

  return h.redirect(authorizationUrl.href)
}

export default [
  /**
   * @satisfies {ServerRoute<{ Query: { returnUrl: string } }>}
   */
  ({
    method: 'GET',
    path: SIGN_IN_PATH,
    handler(request, h) {
      return startSignIn(request, h, request.query.returnUrl)
    },
    options: {
      auth: false,
      validate: {
        // Only `returnUrl` is read. Other keys, such as tracking parameters,
        // are ignored so they do not block sign in.
        query: Joi.object({
          returnUrl: returnUrlSchema.required()
        }).unknown(true)
      }
    }
  }),
  /**
   * The sign in that the provider asks for (OpenID Connect Core, section 4,
   * "Initiating Login from a Third Party"). The provider sends a citizen
   * here when one of its own pages needs a session that has ended. This is
   * the normal sign in, so the provider session and the session here start
   * together and for the same account.
   * @satisfies {ServerRoute<{ Query: { iss: string, target_link_uri: string } }>}
   */
  ({
    method: 'GET',
    path: INITIATE_SIGN_IN_PATH,
    handler(request, h) {
      return startSignIn(request, h, request.query.target_link_uri)
    },
    options: {
      auth: false,
      validate: {
        // OpenID Connect Core, section 4, requires `iss`. It makes
        // `target_link_uri` optional. This route requires it, because the
        // provider always sends it and there is no default page to open.
        query: Joi.object({
          iss: issuerSchema.required(),
          target_link_uri: targetLinkUriSchema.required()
        }).unknown(true)
      }
    }
  }),
  /**
   * @satisfies {ServerRoute<{ Query: { slug: string, previewMode?: string, returnUrl: string } }>}
   */
  ({
    method: 'GET',
    path: SIGN_OUT_PATH,
    async handler(request, h) {
      const oidcConfig = await request.server.app.oidc.getConfig()

      // A session with no tokens is signed out without an ID token hint
      const idToken = getTokens(request.yar)?.idToken

      // The identity stays until the provider sends the citizen back. The
      // sign-out page there has a Cancel link, and a citizen who cancels
      // stays signed in here as well as on the provider.
      const { slug, previewMode, returnUrl } = request.query
      const language = resolveLanguage(request.query, request.yar)
      const stateParam = JSON.stringify({ slug, previewMode, returnUrl })

      // Come back to the host the sign-out started on, so an internal session
      // ends on the internal domain.
      const postLogoutUrl = browserRedirectUri(
        request.info.host,
        SIGNED_OUT_PATH
      )

      const logoutUrl = client.buildEndSessionUrl(oidcConfig, {
        ...(idToken && { id_token_hint: idToken }),
        client_id: config.get('oidc.clientId'),
        // Registered in OIDC_RUNNER_POST_LOGOUT_REDIRECT_URIS — without it
        // the provider shows its own success page instead of returning here
        post_logout_redirect_uri: postLogoutUrl,
        state: stateParam,
        ui_locales: language
      })
      return h.redirect(logoutUrl.href)
    },
    options: {
      auth: false,
      validate: {
        query: signOutStateSchema.unknown(true)
      }
    }
  }),
  /**
   * @satisfies {ServerRoute<{ Query: { code?: string, state?: string, error?: string } }>}
   */
  ({
    method: 'GET',
    path: CALLBACK_PATH,
    async handler(request, h) {
      const transaction = getMatchingSignInTransaction(
        request.yar,
        request.query.state
      )

      // The provider sends `login_required` when the citizen took too long
      // to sign in and the provider has deleted the sign-in. The citizen
      // still wants the page they were going to, so a new sign in starts for
      // it. That sign in replaces this transaction.
      if (request.query.error === SIGN_IN_EXPIRED_ERROR) {
        logger.info(
          signInEvent(
            SIGN_IN_CALLBACK_ACTION,
            SignInOutcome.Failure,
            'signInExpiredAtProvider'
          ),
          '[signInRestarted] The sign in expired at the provider, so a new sign in has started'
        )

        return startSignIn(request, h, transaction.returnUrl)
      }

      const oidcConfig = await request.server.app.oidc.getConfig()

      try {
        const tokens = await exchangeAuthorizationCode(
          oidcConfig,
          transaction,
          request.url.search
        )

        const { claims, email } = storeSignIn(request.yar, tokens)

        notifyIfEmailChanged(request, claims, email)
      } catch (err) {
        logger.error(
          {
            err,
            ...signInEvent(
              SIGN_IN_CALLBACK_ACTION,
              SignInOutcome.Failure,
              'codeExchangeFailed'
            )
          },
          '[signInFailed] Could not complete sign in'
        )
        throw Boom.forbidden('Sign in could not be completed')
      } finally {
        // One attempt per transaction, whether it succeeded or not. To try
        // again the user starts a new sign in and gets a new state, nonce and
        // code verifier.
        clearSignInTransaction(request.yar)
      }

      return h.redirect(transaction.returnUrl)
    },
    options: {
      auth: false,
      validate: {
        // The provider decides what else it sends back with the code and the
        // state, so this route accepts keys it does not name.
        query: Joi.object({
          code: Joi.string().optional(),
          state: Joi.string().optional(),
          error: Joi.string().optional()
        }).unknown(true)
      }
    }
  }),
  /**
   * @satisfies {ServerRoute<{ Query: { state?: string, cancelled?: string } }>}
   */
  ({
    method: 'GET',
    path: SIGNED_OUT_PATH,
    async handler(request, h) {
      const state = parseAndValidateSignOutState(request.query.state)

      // A state that is not valid cannot show whether the citizen cancelled,
      // so sign them out.
      if (!state) {
        await endSession(request)
        throw Boom.badRequest('Sign-out state is not valid')
      }

      const { slug, previewMode, returnUrl } = state
      const signInLink = previewMode
        ? `/homepage/preview/${previewMode}/${slug}`
        : `/homepage/${slug}`

      // The provider's Cancel link comes back here with `cancelled=true`. The
      // citizen stays signed in and goes back to the page they left, so the
      // refresh token stays valid.
      if (request.query.cancelled === 'true') {
        return h.redirect(returnUrl)
      }

      await endSession(request, { slug, previewMode })

      return h.view('auth/signed-out', {
        signInLink,
        language: resolveLanguage(request.query, request.yar),
        languages: getAllLanguages()
      })
    }
  }),
  /**
   * The provider calls this, not the citizen's browser, when it ends the
   * citizen's session: at sign-out, or when their account is deleted (OpenID
   * Connect Back-Channel Logout 1.0). The session is signed out on its next
   * request, because the server cannot look up a session by its `sid`.
   * @satisfies {ServerRoute<{ Payload: { logout_token: string } }>}
   */
  ({
    method: 'POST',
    path: BACKCHANNEL_LOGOUT_PATH,
    async handler(request, h) {
      try {
        const { sid } = await verifyLogoutToken(
          request,
          request.payload.logout_token
        )

        await recordLogout(request.server, sid)
      } catch (err) {
        logger.error(
          err,
          `[backchannelLogoutRejected] Logout token not accepted - ${getErrorMessage(err)}`
        )

        return h
          .response({ error: 'invalid_request' })
          .code(StatusCodes.BAD_REQUEST)
          .header('cache-control', 'no-store')
      }

      return h
        .response()
        .code(StatusCodes.NO_CONTENT)
        .header('cache-control', 'no-store')
    },
    options: {
      auth: false,
      // The provider sends no crumb, and the logout token is the proof
      plugins: { crumb: false },
      validate: {
        payload: Joi.object({ logout_token: Joi.string().required() }).unknown(
          true
        )
      }
    }
  }),
  /**
   * @satisfies {ServerRoute<{ Params: { slug: string }, Query: { returnUrl: string, language?: string } }>}
   */
  ({
    method: 'GET',
    path: '/signin-required/{slug}',
    async handler(request, h) {
      const { slug } = request.params
      const { returnUrl } = request.query
      const form = await getFormMetadataWithoutGuard(slug)

      const { translator } = await getFormTranslator(
        request,
        form,
        form.live ? FormStatus.Live : FormStatus.Draft
      )

      const returnUrlRedirect = `${VIA_HOMEPAGE_PATH}${returnUrl}`
      const signInHref = `${SIGN_IN_PATH}?returnUrl=${encodeURIComponent(returnUrlRedirect)}`

      return h.view('auth/signin-required', {
        signInHref,
        language: resolveLanguage(request.query, request.yar),
        languages: getAllLanguages(),
        context: { translator },
        /**
         * @param {string} key
         * @param {Record<string, unknown>} [opts]
         */
        tR: (key, opts) => runnerT(key, translator.language, opts)
      })
    },
    options: {
      validate: {
        params: Joi.object()
          .keys({
            slug: slugSchema
          })
          .required(),
        query: Joi.object()
          .keys({
            returnUrl: returnUrlSchema.required(),
            language: Joi.string().valid(EN_GB, CY).optional()
          })
          .required()
      }
    }
  }),

  /**
   * @satisfies {ServerRoute<{ Params: FormParams }>}
   */
  ({
    method: 'GET',
    path: `${VIA_HOMEPAGE_PATH}/form${PREVIEW_PATH_PREFIX}/{state}/{slug}/{remainingPath*}`,
    async handler(request, h) {
      const { auth, params } = request
      const { slug } = params
      const { state } = checkFormStatus(params)

      const shouldRedirect = await checkSubmittedFormsAndLink(
        request,
        slug,
        state,
        auth.credentials.accessToken,
        true
      )
      if (shouldRedirect) {
        // Redirect to homepage
        return h.redirect(
          `${HOMEPAGE_PREFIX}${PREVIEW_PATH_PREFIX}/${params.state}/${slug}`
        )
      }

      // Continue to form page if no submitted forms exist
      const { remainingPath, queryParams } = getPathAndQuery(request)
      const returnUrl = `${FORM_PREFIX}${PREVIEW_PATH_PREFIX}/${params.state}/${slug}${remainingPath}${queryParams}`
      return h.redirect(returnUrl)
    },
    options: {
      auth: CITIZEN_AUTH_ROUTE_OPTIONS,
      validate: {
        params: Joi.object()
          .keys({
            slug: slugSchema,
            state: Joi.string()
              .valid(FormStatus.Draft, FormStatus.Live)
              .required(),
            remainingPath: Joi.string().optional()
          })
          .required()
      }
    }
  }),

  /**
   * @satisfies {ServerRoute<{ Params: FormParams }>}
   */
  ({
    method: 'GET',
    path: `${VIA_HOMEPAGE_PATH}/form/{slug}/{remainingPath*}`,
    async handler(request, h) {
      const { auth, params } = request
      const { slug } = params

      const shouldRedirect = await checkSubmittedFormsAndLink(
        request,
        slug,
        FormStatus.Live,
        auth.credentials.accessToken,
        false
      )
      if (shouldRedirect) {
        // Redirect to homepage
        return h.redirect(`${HOMEPAGE_PREFIX}/${slug}`)
      }

      // Continue to form page if no submitted forms exist
      const { remainingPath, queryParams } = getPathAndQuery(request)
      const returnUrl = `${FORM_PREFIX}/${slug}${remainingPath}${queryParams}`
      return h.redirect(returnUrl)
    },
    options: {
      auth: CITIZEN_AUTH_ROUTE_OPTIONS,
      validate: {
        params: Joi.object()
          .keys({
            slug: slugSchema,
            remainingPath: Joi.string().optional()
          })
          .required()
      }
    }
  })
]

/**
 * @import { Request, ResponseToolkit, ServerRoute } from '@hapi/hapi'
 * @import { Yar } from '@hapi/yar'
 * @import { FormParams } from '@defra/forms-engine-plugin/types'
 * @import { SignInTransaction } from '~/src/server/auth/accountSession.js'
 */

/**
 * @typedef {client.TokenEndpointResponse & client.TokenEndpointResponseHelpers} SignInTokens
 */
