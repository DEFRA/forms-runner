import { join } from 'node:path'

import { getUserId } from '@defra/forms-common'
import { getCacheService } from '@defra/forms-engine-plugin/engine/helpers.js'
import { StatusCodes } from 'http-status-codes'
import * as client from 'openid-client'

import { config } from '~/src/config/index.js'
import { CITIZEN_KEY, TOKENS_KEY } from '~/src/server/auth/accountSession.js'
import { verifyLogoutToken } from '~/src/server/auth/backchannelLogout.js'
import { CITIZEN_AUTH_ROUTE_OPTIONS } from '~/src/server/auth/route-options.js'
import { logger } from '~/src/server/common/helpers/logging/logger.js'
import {
  BACKCHANNEL_LOGOUT_PATH,
  INITIATE_SIGN_IN_PATH,
  SIGNED_OUT_PATH,
  SIGN_OUT_PATH
} from '~/src/server/constants.js'
import { getCachedFormTranslatorExternalRoutes } from '~/src/server/i18n/form.js'
import { createServer } from '~/src/server/index.js'
import { getFormMetadataWithoutGuard } from '~/src/server/services/formMetadataGuards.js'
import { renderResponse } from '~/test/helpers/component-helpers.js'
import { getCookieHeader } from '~/test/utils/get-cookie.js'

jest.mock('openid-client')
jest.mock('~/src/server/i18n/form.ts', () => ({
  ...jest.requireActual('~/src/server/i18n/form.ts'),
  getCachedFormTranslatorExternalRoutes: jest.fn()
}))
jest.mock('~/src/server/services/formMetadataGuards.js')
jest.mock('~/src/server/auth/backchannelLogout.js', () => ({
  ...jest.requireActual('~/src/server/auth/backchannelLogout.js'),
  verifyLogoutToken: jest.fn()
}))

const RETURN_PATH = '/homepage/test-form'
const SIGN_IN_URL = `/auth/sign-in?returnUrl=${RETURN_PATH}`
const SIGN_OUT_URL = `${SIGN_OUT_PATH}?slug=test-form&returnUrl=${encodeURIComponent(RETURN_PATH)}`
const CALLBACK_URL = '/auth/callback?code=code-1&state=state-1'
const AUTHORIZATION_URL = 'http://localhost:3011/auth?state=state-1'
const END_SESSION_URL =
  'http://localhost:3011/endSession?state=%7B%22previewMode%22%3A%22draft%22%2C%22slug%22%3A%22my-form-slug%22%7D'
const HOMEPAGE_PREVIEW_PATH = '/homepage/preview/draft/my-form-slug'
const HOMEPAGE_LIVE_PATH = '/homepage/my-form-slug'
const ISSUER = 'http://localhost:3011'
const RESOURCE = 'urn:defra:forms:forms-submission-api'
const SUB = 'sub-1'
const EMAIL = 'citizen@example.com'
const ID_TOKEN = 'header.payload.signature'
const ACCESS_TOKEN = 'access-1'
const REFRESH_TOKEN = 'refresh-1'
const SESSION_PROBE_PATH = '/test/session'
const FORM_STATE_PROBE_PATH = '/test/form-state'
const REVOCATION_ENDPOINT = 'http://localhost:3011/token/revocation'

/**
 * The discovered provider configuration, with the metadata that sign-out
 * reads
 * @param {Record<string, string>} metadata
 * @returns {Configuration}
 */
function mockConfiguration(metadata) {
  return /** @type {Configuration} */ (
    /** @type {unknown} */ ({ serverMetadata: () => metadata })
  )
}

/**
 * A token response carrying just the fields the callback route reads. Cast
 * through `unknown` because the mock leaves out the token type and the
 * helper methods `openid-client` adds to a real grant response.
 * @returns {Awaited<ReturnType<typeof client.authorizationCodeGrant>>}
 */
function mockTokens() {
  return /** @type {Awaited<ReturnType<typeof client.authorizationCodeGrant>>} */ (
    /** @type {unknown} */ ({
      id_token: ID_TOKEN,
      access_token: ACCESS_TOKEN,
      refresh_token: REFRESH_TOKEN,
      expires_in: 300,
      claims: () => ({ iss: ISSUER, sub: SUB, email: EMAIL })
    })
  )
}

/** The provider accepts the code and names the citizen */
function mockSuccessfulExchange() {
  jest.mocked(client.authorizationCodeGrant).mockResolvedValue(mockTokens())
}

describe('sign in routes and sign out routes', () => {
  /** @type {Server} */
  let server

  /**
   * Starts a sign in, so the session carries a transaction to come back to.
   * The host is set so the stored redirect URI does not depend on the
   * machine's hostname, which `inject` would otherwise use.
   */
  function startSignIn() {
    return server.inject({
      method: 'GET',
      url: SIGN_IN_URL,
      headers: { host: 'localhost:3009' }
    })
  }

  /**
   * Reads everything the server-side session holds for a cookie
   * @param {ServerInjectResponse} login - the response that set the cookie
   * @returns {Promise<Record<string, unknown>>}
   */
  async function readSession(login) {
    const response = await server.inject({
      method: 'GET',
      url: SESSION_PROBE_PATH,
      headers: getCookieHeader(login, ['session'])
    })

    return /** @type {Record<string, unknown>} */ (response.result)
  }

  /** Signs a citizen in, returning the response whose cookie holds the session */
  async function signIn() {
    const login = await startSignIn()

    mockSuccessfulExchange()

    const callback = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    expect(callback.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)

    return { login, callback }
  }

  beforeAll(async () => {
    config.set('useSignInFeature', true)

    server = await createServer({
      formFileName: 'basic.js',
      formFilePath: join(import.meta.dirname, '..', 'form', 'definitions'),
      enforceCsrf: false
    })

    server.route({
      method: 'GET',
      path: SESSION_PROBE_PATH,
      options: { auth: false },
      // `_store` is yar's internal copy of the session, which is what gets
      // written to the cache. It is not in yar's typings.
      handler: (request) => ({
        .../** @type {{ _store: Record<string, unknown> }} */ (
          /** @type {unknown} */ (request.yar)
        )._store
      })
    })

    // Reads and writes a form's answers the way the form's own routes do,
    // keyed by the session id and the `state` and `slug` params
    server.route([
      {
        method: 'GET',
        path: `${FORM_STATE_PROBE_PATH}/{slug}/{state?}`,
        options: { auth: false },
        handler: (request) => getCacheService(request.server).getState(request)
      },
      {
        method: 'POST',
        path: `${FORM_STATE_PROBE_PATH}/{slug}/{state?}`,
        options: { auth: false },
        handler: async (request) => {
          await getCacheService(request.server).setState(
            request,
            /** @type {FormSubmissionState} */ (request.payload)
          )
          return null
        }
      }
    ])

    server.route({
      method: 'GET',
      path: '/test/protected',
      options: { auth: CITIZEN_AUTH_ROUTE_OPTIONS },
      handler: () => 'ok'
    })

    await server.initialize()
  })

  afterAll(async () => {
    await server.stop()
    config.set('useSignInFeature', false)
  })

  beforeEach(() => {
    jest
      .mocked(getCachedFormTranslatorExternalRoutes)
      // @ts-expect-error - partial mock of the translator
      .mockResolvedValue({ tForm: () => 'Test form' })
    // @ts-expect-error - partial mock of test data
    jest.mocked(getFormMetadataWithoutGuard).mockResolvedValue({
      id: '661e4ca5039739ef2902b214',
      slug: 'test-form',
      title: 'Test form'
    })
    jest
      .mocked(client.discovery)
      .mockResolvedValue(
        mockConfiguration({ revocation_endpoint: REVOCATION_ENDPOINT })
      )
    jest.mocked(client.randomPKCECodeVerifier).mockReturnValue('verifier-1')
    jest.mocked(client.randomState).mockReturnValue('state-1')
    jest.mocked(client.randomNonce).mockReturnValue('nonce-1')
    jest
      .mocked(client.calculatePKCECodeChallenge)
      .mockResolvedValue('challenge-1')
    jest
      .mocked(client.buildAuthorizationUrlWithPAR)
      .mockResolvedValue(new URL(AUTHORIZATION_URL))
    jest
      .mocked(client.buildEndSessionUrl)
      .mockReturnValue(new URL(END_SESSION_URL))
  })

  it('sends the citizen to the provider with PKCE, state and nonce', async () => {
    const response = await startSignIn()

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(AUTHORIZATION_URL)

    const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
      .calls[0]

    expect(params).toMatchObject({
      // `offline_access` gets a refresh token that outlives the provider
      // session, and the provider accepts it only with a consent prompt.
      // `login` asks for a code on every sign-in.
      scope: 'openid email offline_access',
      prompt: 'login consent',
      state: 'state-1',
      nonce: 'nonce-1',
      code_challenge: 'challenge-1',
      code_challenge_method: 'S256',
      // Naming the resource only at the token endpoint returns an opaque
      // token and no error, so it is named here too
      resource: RESOURCE
    })
  })

  it('names the form to the provider, so the security code email can name it', async () => {
    await startSignIn()

    const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
      .calls[0]

    expect(params).toMatchObject({ service_name: 'Test form' })
  })

  it('still starts the sign in, naming no form, when the form definition cannot be fetched', async () => {
    jest
      .mocked(getCachedFormTranslatorExternalRoutes)
      .mockRejectedValue(new Error('forms-manager unavailable'))

    const response = await startSignIn()

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)

    const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
      .calls[0]

    expect(params).not.toHaveProperty('service_name')
  })

  it('still starts the sign in, naming no form, when the form metadata cannot be fetched', async () => {
    jest
      .mocked(getFormMetadataWithoutGuard)
      .mockRejectedValue(new Error('forms-manager unavailable'))

    const response = await startSignIn()

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)

    const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
      .calls[0]

    expect(params).not.toHaveProperty('service_name')
  })

  it('names no form to the provider when the return path is not a form', async () => {
    await server.inject({
      method: 'GET',
      url: `/auth/sign-in?returnUrl=${encodeURIComponent('/help/privacy/test-form')}`
    })

    const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
      .calls[0]

    expect(params).not.toHaveProperty('service_name')
  })

  it('sends the identity to the provider from sign in when they are still signed in', async () => {
    const { login } = await signIn()
    jest.mocked(client.buildAuthorizationUrlWithPAR).mockClear()

    await server.inject({
      method: 'GET',
      url: SIGN_IN_URL,
      headers: getCookieHeader(login, ['session'])
    })

    const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
      .calls[0]

    expect(params).toMatchObject({ id_token_hint: ID_TOKEN })
  })

  describe('a sign in that the provider asks for', () => {
    const TARGET_LINK_URI = `${ISSUER}/account?client_id=runner`

    /**
     * @param {Record<string, string>} query
     * @param {ServerInjectOptions['headers']} [headers]
     */
    function initiateSignIn(query, headers) {
      return server.inject({
        method: 'GET',
        url: `${INITIATE_SIGN_IN_PATH}?${new URLSearchParams(query).toString()}`,
        headers
      })
    }

    it('starts the normal sign in, and sends the citizen to the provider page afterwards', async () => {
      const login = await initiateSignIn({
        iss: ISSUER,
        target_link_uri: TARGET_LINK_URI
      })

      // The citizen goes to the provider's authorization endpoint, because
      // the provider session has ended and only a full sign in starts a new
      // one.
      expect(login.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(login.headers.location).toBe(AUTHORIZATION_URL)

      mockSuccessfulExchange()

      const callback = await server.inject({
        method: 'GET',
        url: CALLBACK_URL,
        headers: getCookieHeader(login, ['session'])
      })

      // The citizen goes to the provider page that asked for the sign in,
      // because that is the page they tried to open.
      expect(callback.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(callback.headers.location).toBe(TARGET_LINK_URI)
    })

    it("sends the identity to the provider when they're still signed in", async () => {
      const { login } = await signIn()
      jest.mocked(client.buildAuthorizationUrlWithPAR).mockClear()

      await initiateSignIn(
        { iss: ISSUER, target_link_uri: TARGET_LINK_URI },
        getCookieHeader(login, ['session'])
      )

      // The provider can then ask the citizen only for a security code
      const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
        .calls[0]

      expect(params).toMatchObject({ id_token_hint: ID_TOKEN })
    })

    it('sends no identity to the provider when signed out here', async () => {
      await initiateSignIn({ iss: ISSUER, target_link_uri: TARGET_LINK_URI })

      const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
        .calls[0]

      expect(params).not.toHaveProperty('id_token_hint')
    })

    it.each(
      /** @type {{ reason: string, query: Record<string, string> }[]} */ ([
        {
          reason: 'another issuer asks',
          query: {
            iss: 'https://other.example',
            target_link_uri: TARGET_LINK_URI
          }
        },
        {
          reason: 'the page is on another origin',
          query: {
            iss: ISSUER,
            target_link_uri: 'https://other.example/account'
          }
        },
        {
          reason: 'the page is a path with no origin',
          query: { iss: ISSUER, target_link_uri: '/account' }
        },
        { reason: 'no page is given', query: { iss: ISSUER } }
      ])
    )('refuses to start when $reason', async ({ query }) => {
      const response = await initiateSignIn(query)

      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
      expect(client.buildAuthorizationUrlWithPAR).not.toHaveBeenCalled()
    })
  })

  it('takes the email from the ID token, which carries it once the token is bound to a resource', async () => {
    const login = await startSignIn()

    mockSuccessfulExchange()

    const response = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    expect(client.fetchUserInfo).not.toHaveBeenCalled()
    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(RETURN_PATH)
  })

  it('adds the account ID to the log context once the citizen is signed in, so the response log names them', async () => {
    const onResponse = jest.fn(() => getUserId())
    const login = await startSignIn()

    mockSuccessfulExchange()
    server.events.once('response', onResponse)

    await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    expect(onResponse).toHaveReturnedWith(SUB)
  })

  it('asks the token endpoint for a token the submission API will accept', async () => {
    const login = await startSignIn()

    mockSuccessfulExchange()

    await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    // the fourth argument is tokenEndpointParameters; the third is the checks
    const tokenEndpointParameters = jest.mocked(client.authorizationCodeGrant)
      .mock.calls[0][3]

    expect(tokenEndpointParameters).toMatchObject({ resource: RESOURCE })
  })

  it('repeats the redirect URI the sign in sent at the token endpoint, not the host the callback claims', async () => {
    const login = await startSignIn()

    mockSuccessfulExchange()

    // The sign in started on localhost:3009, so the token request must repeat
    // that, even when the callback arrives claiming another host.
    await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: {
        ...getCookieHeader(login, ['session']),
        host: 'evil.example'
      }
    })

    const [, calledUrl] = jest.mocked(client.authorizationCodeGrant).mock
      .calls[0]

    expect(calledUrl).toBeInstanceOf(URL)
    expect(/** @type {URL} */ (calledUrl).origin).toBe('http://localhost:3009')
    expect(/** @type {URL} */ (calledUrl).pathname).toBe('/auth/callback')
  })

  describe('returning to the host the sign in started on', () => {
    const INTERNAL_ORIGIN = 'http://internal.example'
    const INTERNAL_CALLBACK = `${INTERNAL_ORIGIN}/auth/callback`
    const INTERNAL_SIGNED_OUT = `${INTERNAL_ORIGIN}/auth/signed-out`

    it('sends the provider a callback URI on the host the sign in arrived on', async () => {
      await server.inject({
        method: 'GET',
        url: SIGN_IN_URL,
        headers: { host: 'internal.example' }
      })

      const [, params] = jest.mocked(client.buildAuthorizationUrlWithPAR).mock
        .calls[0]

      expect(params).toMatchObject({ redirect_uri: INTERNAL_CALLBACK })
    })

    it('returns to that host after sign-out as well', async () => {
      await server.inject({
        method: 'GET',
        url: SIGN_OUT_URL,
        headers: { host: 'internal.example' }
      })

      const [, params] = jest.mocked(client.buildEndSessionUrl).mock.calls[0]

      expect(params).toMatchObject({
        post_logout_redirect_uri: INTERNAL_SIGNED_OUT
      })
    })
  })

  it('refuses a callback whose state does not match the one it issued', async () => {
    const login = await startSignIn()

    const response = await server.inject({
      method: 'GET',
      url: '/auth/callback?code=code-1&state=someone-elses-state',
      headers: getCookieHeader(login, ['session'])
    })

    expect(response.statusCode).toBe(StatusCodes.FORBIDDEN)
    expect(client.authorizationCodeGrant).not.toHaveBeenCalled()
  })

  it('leaves the transaction intact when a callback state does not match, so the genuine callback still completes', async () => {
    const login = await startSignIn()
    const cookie = getCookieHeader(login, ['session'])

    const mismatched = await server.inject({
      method: 'GET',
      url: '/auth/callback?code=attacker-code&state=someone-elses-state',
      headers: cookie
    })

    expect(mismatched.statusCode).toBe(StatusCodes.FORBIDDEN)
    expect(client.authorizationCodeGrant).not.toHaveBeenCalled()

    mockSuccessfulExchange()

    const genuine = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: cookie
    })

    expect(genuine.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(genuine.headers.location).toBe(RETURN_PATH)
  })

  describe('a sign in that expired at the provider', () => {
    const EXPIRED_CALLBACK_URL = `/auth/callback?error=login_required&error_description=expired&state=state-1&iss=${encodeURIComponent(ISSUER)}`

    it('starts a new sign in for the same page', async () => {
      const login = await startSignIn()
      const cookie = getCookieHeader(login, ['session'])

      const response = await server.inject({
        method: 'GET',
        url: EXPIRED_CALLBACK_URL,
        headers: { ...cookie, host: 'localhost:3009' }
      })

      expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(response.headers.location).toBe(AUTHORIZATION_URL)
      expect(client.buildAuthorizationUrlWithPAR).toHaveBeenCalledTimes(2)
      expect(client.authorizationCodeGrant).not.toHaveBeenCalled()

      mockSuccessfulExchange()

      const callback = await server.inject({
        method: 'GET',
        url: CALLBACK_URL,
        headers: cookie
      })

      expect(callback.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(callback.headers.location).toBe(RETURN_PATH)
    })

    it('refuses the error when its state does not match the sign in this session started', async () => {
      const login = await startSignIn()

      const response = await server.inject({
        method: 'GET',
        url: '/auth/callback?error=login_required&state=someone-elses-state',
        headers: getCookieHeader(login, ['session'])
      })

      expect(response.statusCode).toBe(StatusCodes.FORBIDDEN)
      expect(client.buildAuthorizationUrlWithPAR).toHaveBeenCalledTimes(1)
    })

    it('refuses the error when this session has no sign in to restart', async () => {
      const response = await server.inject({
        method: 'GET',
        url: EXPIRED_CALLBACK_URL
      })

      expect(response.statusCode).toBe(StatusCodes.FORBIDDEN)
      expect(client.buildAuthorizationUrlWithPAR).not.toHaveBeenCalled()
    })

    it('does not start a new sign in for any other error', async () => {
      const login = await startSignIn()

      const response = await server.inject({
        method: 'GET',
        url: '/auth/callback?error=access_denied&state=state-1',
        headers: getCookieHeader(login, ['session'])
      })

      expect(response.statusCode).toBe(StatusCodes.FORBIDDEN)
      expect(client.buildAuthorizationUrlWithPAR).toHaveBeenCalledTimes(1)
    })
  })

  describe('a sign in through account recovery', () => {
    /**
     * Completes a sign in whose ID token carries the given `amr` claim, and
     * returns what the session holds after it
     * @param {unknown} amr
     * @param {string} [signInUrl]
     */
    async function signInWithAmr(amr, signInUrl = SIGN_IN_URL) {
      const login = await server.inject({
        method: 'GET',
        url: signInUrl,
        headers: { host: 'localhost:3009' }
      })

      jest.mocked(client.authorizationCodeGrant).mockResolvedValue(
        /** @type {Awaited<ReturnType<typeof client.authorizationCodeGrant>>} */ (
          /** @type {unknown} */ ({
            ...mockTokens(),
            claims: () => ({ iss: ISSUER, sub: SUB, email: EMAIL, amr })
          })
        )
      )

      const callback = await server.inject({
        method: 'GET',
        url: CALLBACK_URL,
        headers: getCookieHeader(login, ['session'])
      })

      expect(callback.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(callback.headers.location).toBe(RETURN_PATH)

      return readSession(login)
    }

    it('keeps a message for the next page that names the new email address', async () => {
      const stored = await signInWithAmr(['sms', 'otp', 'recovery'])

      expect(stored._flash).toEqual({
        emailChangedNotification: [
          'Your email address has been changed to citizen@example.com'
        ]
      })
    })

    it('keeps the message in Welsh for a citizen using the service in Welsh', async () => {
      const stored = await signInWithAmr(
        ['sms', 'otp', 'recovery'],
        `${SIGN_IN_URL}&language=cy`
      )

      expect(stored._flash).toEqual({
        emailChangedNotification: [
          "Mae eich cyfeiriad e-bost wedi'i newid i citizen@example.com"
        ]
      })
    })

    it.each([
      ['no amr', undefined],
      ['an amr without account recovery', ['otp']],
      ['an amr that is not a list', 'recovery']
    ])('keeps no message for a sign in with %s', async (_name, amr) => {
      const stored = await signInWithAmr(amr)

      expect(stored._flash).toBeFalsy()
    })
  })

  it('consumes the transaction on a successful callback, so a replay of the same URL finds nothing', async () => {
    const login = await startSignIn()
    const cookie = getCookieHeader(login, ['session'])

    mockSuccessfulExchange()

    const first = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: cookie
    })

    expect(first.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)

    const replay = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: cookie
    })

    expect(replay.statusCode).toBe(StatusCodes.FORBIDDEN)
  })

  it('consumes the transaction when the exchange fails, so the same callback cannot be tried again', async () => {
    const login = await startSignIn()
    const cookie = getCookieHeader(login, ['session'])

    jest
      .mocked(client.authorizationCodeGrant)
      .mockRejectedValue(new Error('provider rejected the code'))

    const failed = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: cookie
    })

    expect(failed.statusCode).toBe(StatusCodes.FORBIDDEN)

    mockSuccessfulExchange()

    const retry = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: cookie
    })

    expect(retry.statusCode).toBe(StatusCodes.FORBIDDEN)
  })

  it('refuses a sign in when the provider gives no email, because the identity would be incomplete', async () => {
    const login = await startSignIn()

    const withoutEmail = mockTokens()
    withoutEmail.claims = () =>
      /** @type {ReturnType<typeof withoutEmail.claims>} */ ({
        iss: ISSUER,
        sub: SUB
      })
    jest.mocked(client.authorizationCodeGrant).mockResolvedValue(withoutEmail)

    const response = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    expect(response.statusCode).toBe(StatusCodes.FORBIDDEN)
  })

  it.each([
    ['leaves the service', '?returnUrl=//evil.example'],
    ['names another site outright', '?returnUrl=https://evil.example'],
    ['empty returnUrl', '?returnUrl='],
    ['is missing', '']
  ])(
    'refuses to start a sign in whose return target %s, before the citizen spends one',
    async (_case, query) => {
      const response = await server.inject({
        method: 'GET',
        url: `/auth/sign-in${query}`
      })

      // Refused before the provider is involved. Otherwise the user signs in
      // and lands on a page that does not exist.
      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
      expect(client.buildAuthorizationUrlWithPAR).not.toHaveBeenCalled()
    }
  )

  it('starts a sign in from a link carrying a parameter it has no use for, because a citizen can arrive here from anywhere', async () => {
    const response = await server.inject({
      method: 'GET',
      url: `${SIGN_IN_URL}&utm_source=email`
    })

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(AUTHORIZATION_URL)
  })

  it('retains query parameters when an unauthenticated protected request starts sign in', async () => {
    const response = await server.inject({
      method: 'GET',
      url: '/test/protected?filter=a%20b&filter=c&empty=&flag'
    })

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    const redirectUrl = new URL(
      response.headers.location ?? '',
      'http://localhost'
    )

    expect(redirectUrl.searchParams.get('returnUrl')).toBe(
      '/test/protected?filter=a%20b&filter=c&empty=&flag'
    )
  })

  it('normalises a return target carrying a control character before storing it, so the eventual redirect does not carry it raw', async () => {
    const login = await server.inject({
      method: 'GET',
      url: `/auth/sign-in?returnUrl=${encodeURIComponent(`${RETURN_PATH}\nSet-Cookie: a=b`)}`
    })

    mockSuccessfulExchange()

    const response = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    // The raw string would throw in Node's header validation, outside the
    // route's try/catch, giving a 500 after a successful sign in.
    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(
      '/homepage/test-formSet-Cookie:%20a=b'
    )
  })

  it('performs a sign-out', async () => {
    const login = await startSignIn()

    mockSuccessfulExchange()

    const response = await server.inject({
      method: 'GET',
      url: CALLBACK_URL,
      headers: getCookieHeader(login, ['session'])
    })

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(RETURN_PATH)

    const signOutResponse = await server.inject({
      method: 'GET',
      url: SIGN_OUT_URL,
      headers: getCookieHeader(login, ['session'])
    })

    expect(signOutResponse.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(signOutResponse.headers.location).toBe(END_SESSION_URL)
  })

  describe('sign-out with a Cancel on the provider', () => {
    const FORM_PAGE = '/test-form/page-two'

    /**
     * Signs a citizen in and returns the cookie header of their session
     */
    async function signIn() {
      const login = await startSignIn()
      mockSuccessfulExchange()

      const headers = getCookieHeader(login, ['session'])
      await server.inject({ method: 'GET', url: CALLBACK_URL, headers })

      return headers
    }

    /**
     * The `id_token_hint` that sign-out sends. It is there only while the
     * session holds the citizen's identity.
     * @param {ReturnType<typeof getCookieHeader>} headers
     */
    async function idTokenHint(headers) {
      jest.mocked(client.buildEndSessionUrl).mockClear()
      await server.inject({ method: 'GET', url: SIGN_OUT_URL, headers })

      const [[, parameters]] = jest.mocked(client.buildEndSessionUrl).mock.calls

      return new URLSearchParams(parameters).get('id_token_hint') ?? undefined
    }

    /**
     * The URL the provider sends the citizen back to
     * @param {object} state - the state that sign-out sent
     * @param {boolean} [cancelled] - true when the citizen selected Cancel
     */
    function signedOutUrl(state, cancelled = false) {
      const query = new URLSearchParams({ state: JSON.stringify(state) })

      if (cancelled) {
        query.set('cancelled', 'true')
      }

      return `${SIGNED_OUT_PATH}?${query.toString()}`
    }

    it('sends the page the citizen left to the provider, and keeps them signed in until they come back', async () => {
      const headers = await signIn()

      const response = await server.inject({
        method: 'GET',
        url: `${SIGN_OUT_PATH}?slug=my-form-slug&returnUrl=${encodeURIComponent(FORM_PAGE)}`,
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(client.buildEndSessionUrl).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id_token_hint: 'header.payload.signature',
          state: JSON.stringify({
            slug: 'my-form-slug',
            returnUrl: FORM_PAGE
          })
        })
      )
      expect(await idTokenHint(headers)).toBe('header.payload.signature')
      expect(client.tokenRevocation).not.toHaveBeenCalled()
    })

    it.each([
      [
        'has a return target outside this service',
        'slug=my-form-slug&returnUrl=https%3A%2F%2Fexample.com%2F'
      ],
      [
        'has a protocol-relative return target',
        'slug=my-form-slug&returnUrl=%2F%2Fexample.com%2F'
      ],
      ['has no return target', 'slug=my-form-slug'],
      ['names no form', `returnUrl=${encodeURIComponent(FORM_PAGE)}`]
    ])('refuses a sign-out that %s', async (_, query) => {
      const response = await server.inject({
        method: 'GET',
        url: `${SIGN_OUT_PATH}?${query}`
      })

      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
    })

    it('sends a citizen who cancels back to the page they left, still signed in', async () => {
      const headers = await signIn()

      const response = await server.inject({
        method: 'GET',
        url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }, true),
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(response.headers.location).toBe(FORM_PAGE)
      expect(await idTokenHint(headers)).toBe('header.payload.signature')

      // The citizen is still signed in, so their refresh token must still work
      expect(client.tokenRevocation).not.toHaveBeenCalled()
    })

    it('ends the session when the citizen comes back from a completed sign-out', async () => {
      const headers = await signIn()

      const response = await server.inject({
        method: 'GET',
        url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }),
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.OK)
      expect(await idTokenHint(headers)).toBeUndefined()
    })

    it.each([
      ['a live form', 'my-form-slug', undefined],
      ['a form in preview', 'my-form-slug/draft', 'draft']
    ])(
      'drops the answers to %s when the citizen comes back from a completed sign-out, so they are not left on the server',
      async (_, formPath, previewMode) => {
        const headers = await signIn()
        const formState = `${FORM_STATE_PROBE_PATH}/${formPath}`

        await server.inject({
          method: 'POST',
          url: formState,
          payload: { answer: 'private' },
          headers
        })

        const before = await server.inject({ url: formState, headers })
        expect(before.result).toEqual({ answer: 'private' })

        await server.inject({
          method: 'GET',
          url: signedOutUrl({
            slug: 'my-form-slug',
            previewMode,
            returnUrl: FORM_PAGE
          }),
          headers
        })

        // The old cookie still names the old session id, so this reads the
        // key the answers were kept under
        const after = await server.inject({ url: formState, headers })
        expect(after.result).toEqual({})
      }
    )

    it('drops the session and gives the browser a new one when the citizen comes back from a completed sign-out', async () => {
      const headers = await signIn()

      const response = await server.inject({
        method: 'GET',
        url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }),
        headers
      })

      expect(getCookieHeader(response, ['session'])).not.toEqual(headers)

      const session = await server.inject({
        method: 'GET',
        url: SESSION_PROBE_PATH,
        headers
      })
      expect(session.result).toEqual({})
    })

    it('keeps the answers when the citizen cancels the sign-out', async () => {
      const headers = await signIn()
      const formState = `${FORM_STATE_PROBE_PATH}/my-form-slug`

      await server.inject({
        method: 'POST',
        url: formState,
        payload: { answer: 'kept' },
        headers
      })

      await server.inject({
        method: 'GET',
        url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }, true),
        headers
      })

      const after = await server.inject({ url: formState, headers })
      expect(after.result).toEqual({ answer: 'kept' })
    })

    it('revokes the refresh token at the discovered revocation endpoint when the citizen comes back from a completed sign-out', async () => {
      const headers = await signIn()

      await server.inject({
        method: 'GET',
        url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }),
        headers
      })

      expect(client.tokenRevocation).toHaveBeenCalledTimes(1)
      expect(client.tokenRevocation).toHaveBeenCalledWith(
        expect.objectContaining({ serverMetadata: expect.any(Function) }),
        REFRESH_TOKEN,
        { token_type_hint: 'refresh_token' }
      )
    })

    it.each([
      [
        'the provider refuses the revocation',
        () => {
          jest
            .mocked(client.tokenRevocation)
            .mockRejectedValue(new Error('revocation failed'))
          return undefined
        }
      ],
      [
        'discovery fails',
        () =>
          // The plugin keeps the first discovery result, so the failure is
          // set on the plugin rather than on openid-client
          jest
            .spyOn(server.app.oidc, 'getConfig')
            .mockRejectedValue(new Error('provider unreachable'))
      ]
    ])(
      'signs the citizen out, and shows the signed-out page, when %s',
      async (_, fail) => {
        const headers = await signIn()
        const failure = fail()
        const error = jest.spyOn(logger, 'error').mockReturnValue(undefined)

        const { container, response } = await renderResponse(server, {
          method: 'GET',
          url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }),
          headers
        })

        expect(response.statusCode).toBe(StatusCodes.OK)
        expect(
          container.getByRole('heading', {
            name: 'You have signed out',
            level: 1
          })
        ).toBeInTheDocument()
        expect(error).toHaveBeenCalledWith(
          expect.any(Error),
          expect.stringContaining('[tokenRevocationFailed]')
        )

        // Sign-out needs the provider again to show the ID token hint
        failure?.mockRestore()
        expect(await idTokenHint(headers)).toBeUndefined()
      }
    )

    it('signs the citizen out without a revocation when discovery lists no revocation endpoint', async () => {
      const headers = await signIn()
      const getConfig = jest
        .spyOn(server.app.oidc, 'getConfig')
        .mockResolvedValue(mockConfiguration({}))
      const error = jest.spyOn(logger, 'error').mockReturnValue(undefined)

      const response = await server.inject({
        method: 'GET',
        url: signedOutUrl({ slug: 'my-form-slug', returnUrl: FORM_PAGE }),
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.OK)
      expect(client.tokenRevocation).not.toHaveBeenCalled()
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('[tokenRevocationSkipped]')
      )

      getConfig.mockRestore()
      expect(await idTokenHint(headers)).toBeUndefined()
    })

    const invalidStates = [
      ['cannot be read', 'not-json'],
      ['names no form', JSON.stringify({ returnUrl: FORM_PAGE })],
      ['has no return target', JSON.stringify({ slug: 'my-form-slug' })],
      [
        'has a __proto__ key',
        `{"slug":"my-form-slug","returnUrl":"${FORM_PAGE}","__proto__":{"polluted":true}}`
      ],
      ...['https://example.com/', '//example.com/', 'javascript:alert(1)'].map(
        (returnUrl) => [
          `has the return target ${returnUrl}`,
          JSON.stringify({ slug: 'my-form-slug', returnUrl })
        ]
      )
    ]

    it.each(
      invalidStates.flatMap(([description, state]) => [
        [`${description}, on a completed sign-out`, state, false],
        [`${description}, on a cancel`, state, true]
      ])
    )(
      'shows an error, and signs the citizen out, when the state %s',
      async (_, state, cancelled) => {
        const headers = await signIn()
        const query = new URLSearchParams({ state })

        if (cancelled) {
          query.set('cancelled', 'true')
        }

        const response = await server.inject({
          method: 'GET',
          url: `${SIGNED_OUT_PATH}?${query.toString()}`,
          headers
        })

        expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
        expect(await idTokenHint(headers)).toBeUndefined()
        expect(client.tokenRevocation).toHaveBeenCalledWith(
          expect.anything(),
          REFRESH_TOKEN,
          { token_type_hint: 'refresh_token' }
        )
      }
    )
  })

  describe('back-channel logout', () => {
    const SID = 'sid-1'

    /** @param {string} [logoutToken] */
    function postLogout(logoutToken = 'logout-token') {
      return server.inject({
        method: 'POST',
        url: BACKCHANNEL_LOGOUT_PATH,
        payload: { logout_token: logoutToken }
      })
    }

    /** Signs in with a provider session id, returning the cookie header */
    async function signInWithSid(sid = SID) {
      const login = await startSignIn()
      const tokens = mockTokens()
      jest.mocked(client.authorizationCodeGrant).mockResolvedValue(
        /** @type {typeof tokens} */ (
          /** @type {unknown} */ ({
            ...tokens,
            claims: () => ({ iss: ISSUER, sub: SUB, email: EMAIL, sid })
          })
        )
      )
      const headers = getCookieHeader(login, ['session'])
      await server.inject({ method: 'GET', url: CALLBACK_URL, headers })

      return headers
    }

    it('keeps the provider session id in the identity', async () => {
      const headers = await signInWithSid()
      const response = await server.inject({
        method: 'GET',
        url: SESSION_PROBE_PATH,
        headers
      })

      expect(
        /** @type {Record<string, { sid?: string } >} */ (response.result)[
          CITIZEN_KEY
        ].sid
      ).toBe(SID)
    })

    it('signs out the session the provider ended', async () => {
      const headers = await signInWithSid(SID)

      jest.mocked(verifyLogoutToken).mockResolvedValue({ sub: SUB, sid: SID })
      const logout = await postLogout()

      expect(logout.statusCode).toBe(StatusCodes.NO_CONTENT)
      expect(logout.headers['cache-control']).toContain('no-store')

      const response = await server.inject({
        method: 'GET',
        url: '/test/protected',
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(response.headers.location).toContain('/auth/sign-in')
    })

    it('leaves a different session signed in', async () => {
      const headers = await signInWithSid('sid-other')

      jest.mocked(verifyLogoutToken).mockResolvedValue({ sub: SUB, sid: SID })
      await postLogout()

      const response = await server.inject({
        method: 'GET',
        url: '/test/protected',
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.OK)
    })

    it('rejects a token that does not verify', async () => {
      jest.mocked(verifyLogoutToken).mockRejectedValue(new Error('bad token'))

      const response = await postLogout()

      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
      expect(response.result).toEqual({ error: 'invalid_request' })
    })

    it('rejects a request with no logout_token', async () => {
      const response = await server.inject({
        method: 'POST',
        url: BACKCHANNEL_LOGOUT_PATH,
        payload: {}
      })

      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
      expect(verifyLogoutToken).not.toHaveBeenCalled()
    })
  })

  describe('where the tokens are kept', () => {
    it('keeps the identity and the tokens apart in the server-side session', async () => {
      const { login } = await signIn()

      const session = await readSession(login)

      expect(session[CITIZEN_KEY]).toEqual({
        iss: ISSUER,
        sub: SUB,
        email: EMAIL
      })
      expect(session[TOKENS_KEY]).toEqual({
        accessToken: ACCESS_TOKEN,
        accessTokenExpiresAt: expect.any(Number),
        refreshToken: REFRESH_TOKEN,
        idToken: ID_TOKEN
      })
    })

    it('works out when the access token expires from expires_in', async () => {
      const before = Date.now()
      const { login } = await signIn()
      const after = Date.now()

      const tokenSet = /** @type {TokenSet} */ (
        (await readSession(login))[TOKENS_KEY]
      )

      expect(tokenSet.accessTokenExpiresAt).toBeGreaterThanOrEqual(
        before + 300_000
      )
      expect(tokenSet.accessTokenExpiresAt).toBeLessThanOrEqual(after + 300_000)
    })

    it('sends no token value to the browser in any cookie', async () => {
      const { login, callback } = await signIn()

      const cookies = [login, callback]
        .flatMap((response) => response.headers['set-cookie'] ?? [])
        .join('\n')

      expect(cookies).not.toContain(ACCESS_TOKEN)
      expect(cookies).not.toContain(REFRESH_TOKEN)
      expect(cookies).not.toContain(ID_TOKEN)
    })

    it.each([
      ['refresh_token', { refresh_token: undefined }],
      ['expires_in', { expires_in: undefined }],
      ['access_token', { access_token: undefined }]
    ])(
      'refuses a sign in when the token response has no %s',
      async (_field, overrides) => {
        const login = await startSignIn()

        jest
          .mocked(client.authorizationCodeGrant)
          .mockResolvedValue(Object.assign(mockTokens(), overrides))

        const response = await server.inject({
          method: 'GET',
          url: CALLBACK_URL,
          headers: getCookieHeader(login, ['session'])
        })

        expect(response.statusCode).toBe(StatusCodes.FORBIDDEN)

        const session = await readSession(login)
        expect(session[CITIZEN_KEY]).toBeUndefined()
        expect(session[TOKENS_KEY]).toBeUndefined()
      }
    )

    it('names the ID token to the provider on sign out, and removes the tokens when the citizen comes back', async () => {
      const { login } = await signIn()

      const signOutResponse = await server.inject({
        method: 'GET',
        url: SIGN_OUT_URL,
        headers: getCookieHeader(login, ['session'])
      })

      expect(signOutResponse.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)

      const [, params] = jest.mocked(client.buildEndSessionUrl).mock.calls[0]
      expect(params).toMatchObject({ id_token_hint: ID_TOKEN })

      const state = JSON.stringify({
        slug: 'test-form',
        returnUrl: RETURN_PATH
      })
      const signedOutResponse = await server.inject({
        method: 'GET',
        url: `${SIGNED_OUT_PATH}?${new URLSearchParams({ state }).toString()}`,
        headers: getCookieHeader(login, ['session'])
      })

      expect(signedOutResponse.statusCode).toBe(StatusCodes.OK)

      const session = await readSession(login)
      expect(session[CITIZEN_KEY]).toBeUndefined()
      expect(session[TOKENS_KEY]).toBeUndefined()
    })
  })

  it('renders the signed-out page with correct links in preview mode (English text)', async () => {
    const { container, response, document } = await renderResponse(server, {
      method: 'GET',
      url: `${SIGNED_OUT_PATH}?state=%7B%22previewMode%22%3A%22draft%22%2C%22slug%22%3A%22my-form-slug%22%2C%22returnUrl%22%3A%22%2Fhomepage%2Fmy-form-slug%22%7D`
    })

    expect(response.statusCode).toBe(StatusCodes.OK)
    const $heading = container.getByRole('heading', { level: 1 })
    const $signInAgain = container.getByRole('link', { name: 'sign in again' })
    const $goToGovUk = container.getByRole('link', {
      name: 'go to the GOV.UK homepage'
    })
    expect($heading.textContent.trim()).toBe('You have signed out')
    expect($signInAgain).toHaveAttribute('href', HOMEPAGE_PREVIEW_PATH)
    expect($goToGovUk).toBeInTheDocument()
    const $bodyElems = Array.from(document.getElementsByClassName('govuk-body'))
    const bodyText = $bodyElems.map((elem) => elem.textContent).join(' ')
    expect(bodyText).toContain('Or go to the GOV.UK homepage')
    expect(bodyText).toContain('To go back')
  })

  it('renders the signed-out page with correct links in preview mode (Welsh text)', async () => {
    const { container, response, document } = await renderResponse(server, {
      method: 'GET',
      url: `${SIGNED_OUT_PATH}?state=%7B%22previewMode%22%3A%22draft%22%2C%22slug%22%3A%22my-form-slug%22%2C%22returnUrl%22%3A%22%2Fhomepage%2Fmy-form-slug%22%7D&language=cy`
    })

    expect(response.statusCode).toBe(StatusCodes.OK)
    const $heading = container.getByRole('heading', { level: 1 })
    const $signInAgain = container.getByRole('link', {
      name: 'mewngofnodi eto'
    })
    const $goToGovUk = container.getByRole('link', {
      name: 'ewch i hafan GOV.UK'
    })
    expect($heading.textContent.trim()).toBe('Rydych chi wedi allgofnodi')
    expect($signInAgain).toHaveAttribute('href', HOMEPAGE_PREVIEW_PATH)
    expect($goToGovUk).toBeInTheDocument()
    const $bodyElems = Array.from(document.getElementsByClassName('govuk-body'))
    const bodyText = $bodyElems.map((elem) => elem.textContent).join(' ')
    expect(bodyText).toContain('Neu ewch i hafan GOV.UK')
    expect(bodyText).toContain('I fynd yn ôl')
  })

  it('renders the signed-out page with correct links in live mode', async () => {
    const { container, response } = await renderResponse(server, {
      method: 'GET',
      url: `${SIGNED_OUT_PATH}?state=%7B%22slug%22%3A%22my-form-slug%22%2C%22returnUrl%22%3A%22%2Fhomepage%2Fmy-form-slug%22%7D`
    })

    expect(response.statusCode).toBe(StatusCodes.OK)
    const $signInAgain = container.getByRole('link', { name: 'sign in again' })
    const $goToGovUk = container.getByRole('link', {
      name: 'go to the GOV.UK homepage'
    })
    expect($signInAgain).toHaveAttribute('href', HOMEPAGE_LIVE_PATH)
    expect($goToGovUk).toBeInTheDocument()
  })
})

describe('sign in routes, feature flag off', () => {
  /** @type {Server} */
  let server

  beforeAll(async () => {
    // Read inside the plugin's `register`, not at module scope, so the flag
    // must already be false before the server — and its router — is built.
    config.set('useSignInFeature', false)

    server = await createServer({
      formFileName: 'basic.js',
      formFilePath: join(import.meta.dirname, '..', 'form', 'definitions'),
      enforceCsrf: false
    })

    await server.initialize()
  })

  afterAll(async () => {
    await server.stop()
    config.set('useSignInFeature', false)
  })

  it.each([
    ['/auth/sign-in', '/auth/sign-in'],
    ['/auth/callback', '/auth/callback'],
    ['/auth/sign-out', '/auth/sign-out'],
    [RETURN_PATH, '/homepage/{slug}']
  ])(
    'is not registered when the sign-in feature is off (%s)',
    (path, ownRouteTemplate) => {
      // A catch-all legacy redirect answers every short path this service
      // has ever served, so an unregistered route is not visible as "no
      // route matched" — it's visible as some other route being the one
      // that matched. Comparing against the route each handler would own
      // proves this one didn't.
      expect(server.match('get', path)?.path).not.toBe(ownRouteTemplate)
    }
  )
})

/**
 * @import { Server, ServerInjectOptions, ServerInjectResponse } from '@hapi/hapi'
 * @import { TokenSet } from '~/src/server/auth/accountSession.js'
 * @import { Configuration } from 'openid-client'
 * @import { FormSubmissionState } from '@defra/forms-engine-plugin/types'
 */
