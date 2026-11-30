import { join } from 'node:path'

import { FormStatus } from '@defra/forms-model'
import Boom from '@hapi/boom'
import { within } from '@testing-library/dom'
import { addDays } from 'date-fns'
import { StatusCodes } from 'http-status-codes'
import * as client from 'openid-client'

import { config } from '~/src/config/index.js'
import { logger } from '~/src/server/common/helpers/logging/logger.js'
import { FormRowStatus } from '~/src/server/constants.js'
import { sessionNames } from '~/src/server/helpers/session-names.js'
import { createServer } from '~/src/server/index.js'
import { addInFlightForms } from '~/src/server/routes/homepage.js'
import {
  getFormDefinition,
  getFormMetadata
} from '~/src/server/services/formsService.js'
import {
  getFormRecords,
  linkSubmissionsToUser
} from '~/src/server/services/submissionService.js'
import * as fixtures from '~/test/fixtures/index.js'
import { renderResponse } from '~/test/helpers/component-helpers.js'
import { citizenSession } from '~/test/utils/citizen-session.js'

// The homepage reads the allowed forms once, when it loads, so they are set
// here, before anything imports it
jest.mock('~/src/config/index', () => {
  const actual = jest.requireActual('~/src/config/index')

  actual.config.set('submissionLinking.allowedForms', [
    { formId: 'allowed-form-with-name', formName: 'Test form' },
    { formId: 'allowed-form-with-empty-name', formName: '' },
    { formId: 'allowed-form-with-null-name', formName: null },
    { formId: 'allowed-form-with-no-name' }
  ])

  return actual
})
jest.mock('~/src/server/services/formsService.js')
jest.mock('~/src/server/services/submissionService.js')
jest.mock('openid-client', () => ({
  ...jest.requireActual('openid-client'),
  discovery: jest.fn(),
  refreshTokenGrant: jest.fn()
}))

const HOMEPAGE_URL = '/homepage/test-form'
const NO_AUTH_URL = '/help/accessibility-statement/test-form'
const FLASH_SEED_PATH = '/test/flash/email-changed'
const EMAIL_CHANGED = 'Your email address has been changed to new@example.com'
const EMAIL = 'citizen@example.com'
const SUB = 'sub-1'
const FORM_ID = fixtures.form.metadata.id

/** A citizen who has signed in, as the citizen-session scheme presents them */
const credentials = {
  iss: 'http://localhost:3011',
  sub: SUB,
  email: EMAIL,
  accessToken: 'access-1',
  accessTokenExpiresAt: Date.now() + 300_000,
  refreshToken: 'refresh-1',
  idToken: 'id-1'
}

const identity = {
  iss: credentials.iss,
  sub: SUB,
  email: EMAIL
}

/**
 * The citizen's tokens, with an access token that has the given number of
 * seconds left
 * @param {number} secondsLeft
 */
function tokenSet(secondsLeft) {
  return {
    accessToken: 'access-1',
    accessTokenExpiresAt: Date.now() + secondsLeft * 1000,
    refreshToken: 'refresh-1',
    idToken: 'header.payload.signature'
  }
}

/** Two saved forms, as forms-submission-api describes them */
/** @type {SavedForm[]} */
const savedForms = [
  {
    magicLinkId: 'link-1',
    referenceNumber: 'CCC-333',
    formTitle: 'test-form',
    createdAt: '2026-08-21T09:00:00.000Z',
    expireAt: '2026-09-12T09:00:00.000Z',
    status: FormRowStatus.InProgress
  },
  {
    magicLinkId: 'link-2',
    referenceNumber: 'AAA-111',
    formTitle: 'test-form',
    createdAt: '2026-09-09T09:00:00.000Z',
    expireAt: '2026-10-07T09:00:00.000Z',
    status: FormRowStatus.InProgress
  },
  {
    magicLinkId: 'link-3',
    referenceNumber: 'BBB-222',
    formTitle: 'test-form',
    createdAt: '2026-11-09T09:00:00.000Z',
    expireAt: '2026-12-07T09:00:00.000Z',
    status: FormRowStatus.Submitted
  }
]

/** Two saved forms, as forms-submission-api describes them */
/** @type {SavedForm[]} */
const savedAndExpiredForms = [
  {
    magicLinkId: 'link-1',
    referenceNumber: 'CCC-333',
    formTitle: 'test-form',
    createdAt: '2026-08-21T09:00:00.000Z',
    expireAt: '2026-09-12T09:00:00.000Z',
    status: FormRowStatus.InProgress
  },
  {
    magicLinkId: 'link-2',
    referenceNumber: 'AAA-111',
    formTitle: 'test-form',
    createdAt: '2026-09-09T09:00:00.000Z',
    expireAt: '2026-10-07T09:00:00.000Z',
    status: FormRowStatus.InProgress
  },
  {
    magicLinkId: 'link-3',
    referenceNumber: 'EEE-444',
    formTitle: 'test-form',
    createdAt: '2026-09-09T09:00:00.000Z',
    expireAt: '2026-09-11T09:00:00.000Z',
    status: FormRowStatus.Expired
  }
]

const savedAndProcessingForms = [
  {
    referenceNumber: 'PRO-123',
    formTitle: 'test-form2',
    status: FormRowStatus.Processing
  },
  {
    magicLinkId: 'link-1',
    referenceNumber: 'CCC-333',
    formTitle: 'test-form',
    status: FormRowStatus.InProgress,
    createdAt: new Date().toISOString(),
    expireAt: addDays(new Date(), 30).toISOString()
  }
]

describe('per-form homepage', () => {
  /** @type {Server} */
  let server

  /** @type {ReturnType<typeof citizenSession>} */
  let session

  beforeAll(async () => {
    config.set('useSignInFeature', true)

    server = await createServer({
      formFileName: 'basic.js',
      formFilePath: join(import.meta.dirname, '..', 'form', 'definitions'),
      enforceCsrf: false
    })

    session = citizenSession(server)

    // Keeps the message that the sign-in callback keeps after account
    // recovery (see auth.test.js)
    server.route({
      method: 'POST',
      path: FLASH_SEED_PATH,
      options: { auth: false },
      handler(request) {
        request.yar.flash(sessionNames.emailChangedNotification, EMAIL_CHANGED)
        return null
      }
    })

    await server.initialize()
  })

  afterAll(async () => {
    await server.stop()
    config.set('useSignInFeature', false)
  })

  beforeEach(() => {
    jest.mocked(getFormMetadata).mockResolvedValue(fixtures.form.metadata)
    jest.mocked(getFormDefinition).mockResolvedValue(fixtures.form.definition)
    jest.mocked(getFormRecords).mockResolvedValue([])
    jest
      .mocked(client.discovery)
      .mockResolvedValue(/** @type {client.Configuration} */ ({}))
  })

  it('sends a signed-out citizen to sign in first', async () => {
    const response = await server.inject({
      method: 'GET',
      url: HOMEPAGE_URL
    })

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(
      '/auth/sign-in?returnUrl=%2Fhomepage%2Ftest-form'
    )
  })

  it('answers not found for a form that does not exist', async () => {
    jest.mocked(getFormMetadata).mockRejectedValue(Boom.notFound())

    const response = await server.inject({
      method: 'GET',
      url: '/homepage/no-such-form',
      auth: { strategy: 'citizen-session', credentials }
    })

    expect(response.statusCode).toBe(StatusCodes.NOT_FOUND)
  })

  it('sends a signed-out citizen to sign in without checking the form exists', async () => {
    jest.mocked(getFormMetadata).mockRejectedValue(Boom.notFound())

    const response = await server.inject({
      method: 'GET',
      url: '/homepage/no-such-form'
    })

    expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
    expect(response.headers.location).toBe(
      '/auth/sign-in?returnUrl=%2Fhomepage%2Fno-such-form'
    )
  })

  it('shows the caption, the form name and the start button to a signed-in citizen', async () => {
    const { container } = await renderResponse(server, {
      method: 'GET',
      url: HOMEPAGE_URL,
      auth: { strategy: 'citizen-session', credentials }
    })

    expect(
      container.getByRole('heading', { name: 'Test form', level: 1 })
    ).toBeInTheDocument()

    const $start = container.getByRole('button', { name: 'Start a new form' })
    expect($start).toBeInTheDocument()

    const $form = container.getByRole('form')
    const action = $form.getAttribute('action')
    expect(action).toBe('/start-new-form/test-form')

    expect(
      container.queryByRole('region', { name: 'Important' })
    ).not.toBeInTheDocument()
    expect(container.getByRole('link', { name: 'Forms' })).toHaveAttribute(
      'href',
      HOMEPAGE_URL
    )
  })

  it('shows the caption and the start button in Welsh on a Welsh homepage', async () => {
    jest.mocked(getFormDefinition).mockResolvedValue({
      ...fixtures.form.definition,
      metadata: { translations: { cy: {} } }
    })

    const { container } = await renderResponse(server, {
      method: 'GET',
      url: `${HOMEPAGE_URL}?language=cy`,
      auth: { strategy: 'citizen-session', credentials }
    })

    expect(container.getByText('Rheoli eich ffurflen')).toBeInTheDocument()
    expect(
      container.getByRole('button', { name: 'Dechrau ffurflen newydd' })
    ).toBeInTheDocument()
  })

  it('shows the signed-in citizen’s email, linked to their homepage', async () => {
    const { container } = await renderResponse(server, {
      method: 'GET',
      url: HOMEPAGE_URL,
      auth: { strategy: 'citizen-session', credentials }
    })

    expect(container.getByRole('link', { name: EMAIL })).toHaveAttribute(
      'href',
      HOMEPAGE_URL
    )
  })

  it('names this client and the homepage on the Security link, so the account pages can send the citizen back', async () => {
    const { container } = await renderResponse(server, {
      method: 'GET',
      url: HOMEPAGE_URL,
      auth: { strategy: 'citizen-session', credentials }
    })

    const href = container
      .getByRole('link', { name: 'Security' })
      .getAttribute('href')
    const security = new URL(String(href))

    expect(security.origin).toBe('http://localhost:3011')
    expect(security.pathname).toBe('/account')
    expect(Object.fromEntries(security.searchParams)).toEqual({
      client_id: 'runner',
      returnUrl: `${config.get('baseUrl')}${HOMEPAGE_URL}`
    })
  })

  it('sends the page the citizen is on with the Sign out link, so a Cancel can bring them back', async () => {
    const { container } = await renderResponse(server, {
      method: 'GET',
      url: HOMEPAGE_URL,
      auth: { strategy: 'citizen-session', credentials }
    })

    expect(container.getByRole('link', { name: 'Sign out' })).toHaveAttribute(
      'href',
      `/auth/sign-out?slug=test-form&returnUrl=${encodeURIComponent(HOMEPAGE_URL)}`
    )
  })

  describe('after the citizen has changed their email address through account recovery', () => {
    it('shows the change in a success banner, on the first visit only', async () => {
      const headers = await session.start(identity, tokenSet(300))
      await server.inject({ method: 'POST', url: FLASH_SEED_PATH, headers })

      const first = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        headers
      })

      const $banner = first.container.getByRole('alert')
      expect($banner).toHaveClass('govuk-notification-banner--success')
      expect(within($banner).getByText(EMAIL_CHANGED)).toBeInTheDocument()

      const second = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        headers
      })

      expect(second.response.statusCode).toBe(StatusCodes.OK)
      expect(second.container.queryByRole('alert')).not.toBeInTheDocument()
      expect(
        second.container.queryByText(EMAIL_CHANGED)
      ).not.toBeInTheDocument()
    })
  })

  describe('preview homepages', () => {
    it('sends a signed-out user to sign in, returning to the preview homepage', async () => {
      const response = await server.inject({
        method: 'GET',
        url: '/homepage/preview/draft/test-form'
      })

      expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(response.headers.location).toBe(
        '/auth/sign-in?returnUrl=%2Fhomepage%2Fpreview%2Fdraft%2Ftest-form'
      )
    })

    it('starts the draft preview form from the draft preview homepage', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/homepage/preview/draft/test-form',
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(
        container.getByRole('heading', { name: 'Test form', level: 1 })
      ).toBeInTheDocument()

      const $start = container.getByRole('button', { name: 'Start a new form' })
      expect($start).toBeInTheDocument()

      const $form = container.getByRole('form')
      const action = $form.getAttribute('action')
      expect(action).toBe('/start-new-form/preview/draft/test-form')
    })

    it('starts the live preview form from the live preview homepage', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/homepage/preview/live/test-form',
        auth: { strategy: 'citizen-session', credentials }
      })

      const $start = container.getByRole('button', { name: 'Start a new form' })
      expect($start).toBeInTheDocument()

      const $form = container.getByRole('form')
      const action = $form.getAttribute('action')
      expect(action).toBe('/start-new-form/preview/live/test-form')
    })

    it('links the signed-in user’s email to the preview homepage they are on', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/homepage/preview/draft/test-form',
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(container.getByRole('link', { name: EMAIL })).toHaveAttribute(
        'href',
        '/homepage/preview/draft/test-form'
      )
    })

    it('warns that a draft preview is not for personal information', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/homepage/preview/draft/test-form',
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(
        container.getByRole('region', { name: 'Important' })
      ).toHaveTextContent(
        'This is a preview of a draft form. Do not enter personal information.'
      )
    })

    it('warns that a live preview is not for personal information', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: '/homepage/preview/live/test-form',
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(
        container.getByRole('region', { name: 'Important' })
      ).toHaveTextContent(
        'This is a preview of a live form. Do not enter personal information.'
      )
    })

    it('rejects a state that is not draft or live', async () => {
      const response = await server.inject({
        method: 'GET',
        url: '/homepage/preview/banana/test-form',
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST)
    })
  })

  it('shows a signed-out citizen no account control, on a page that does not gate on auth', async () => {
    // The account menu only says who is signed in, so a signed-out user sees
    // the plain header. They reach sign in through a page that requires it.
    const { container } = await renderResponse(server, {
      method: 'GET',
      url: NO_AUTH_URL
    })

    expect(
      container.queryByRole('link', { name: EMAIL })
    ).not.toBeInTheDocument()
  })

  it('shows no account control at all when the sign-in feature is off', async () => {
    config.set('useSignInFeature', false)

    const { container } = await renderResponse(server, {
      method: 'GET',
      url: NO_AUTH_URL
    })

    config.set('useSignInFeature', true)

    expect(
      container.getByRole('heading', {
        name: 'Accessibility statement for this form',
        level: 1
      })
    ).toBeInTheDocument()
    expect(
      container.queryByRole('link', { name: 'Sign in' })
    ).not.toBeInTheDocument()
  })

  describe('the saved forms table', () => {
    it('lists a saved form under the headings the citizen needs', async () => {
      jest.mocked(getFormRecords).mockResolvedValue(savedForms)

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      const table = container.getByRole('table')

      expect(
        within(table).getByRole('columnheader', { name: 'Reference number' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Status' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Last updated' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Saved until' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Actions' })
      ).toBeInTheDocument()

      expect(
        within(table).getByRole('cell', { name: 'CCC-333' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('cell', { name: 'AAA-111' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('cell', { name: 'BBB-222' })
      ).toBeInTheDocument()

      // 09:00 UTC is 10:00am in British Summer Time
      expect(
        within(table).getByRole('cell', { name: '21 August 2026 at 10:00am' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('cell', {
          name: '12 September 2026 at 10:00am'
        })
      ).toBeInTheDocument()
    })

    it('lists a saved form including any ones that are "processing"', async () => {
      // @ts-expect-error - partial mock of test data
      jest.mocked(getFormRecords).mockResolvedValue(savedAndProcessingForms)

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      const table = container.getByRole('table')

      expect(
        within(table).getByRole('columnheader', { name: 'Reference number' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Status' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Last updated' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Saved until' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('columnheader', { name: 'Actions' })
      ).toBeInTheDocument()

      const cells = within(table).getAllByRole('cell')
      expect(cells[0].textContent.trim()).toBe('PRO-123')
      expect(cells[1].textContent.trim()).toBe('Processing')
      expect(cells[2].textContent.trim()).toBe('')
      expect(cells[3].textContent.trim()).toBe('')
      // No actions should be shown
      expect(cells[4].innerHTML).not.toContain('Continue')
      expect(cells[4].innerHTML).not.toContain('Delete')

      expect(cells[5].textContent.trim()).toBe('CCC-333')
      expect(cells[6].textContent.trim()).toBe('In progress')
      // Ignore dates in this row (cells[7] and cells[8])
      expect(cells[9].innerHTML).toContain('Continue')
      expect(cells[9].innerHTML).toContain('Delete')
    })

    it('writes the dates in Welsh on a Welsh homepage', async () => {
      jest.mocked(getFormRecords).mockResolvedValue(savedForms)
      jest.mocked(getFormDefinition).mockResolvedValue({
        ...fixtures.form.definition,
        metadata: { translations: { cy: {} } }
      })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${HOMEPAGE_URL}?language=cy`,
        auth: { strategy: 'citizen-session', credentials }
      })

      const table = container.getByRole('table')

      expect(
        within(table).getByRole('cell', { name: '21 Awst 2026 am 10:00yb' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('cell', { name: '12 Medi 2026 am 10:00yb' })
      ).toBeInTheDocument()
    })

    it('asks only for the forms of the citizen signed in, using their token', async () => {
      await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(getFormRecords).toHaveBeenCalledWith(
        'access-1',
        fixtures.form.metadata.id,
        undefined
      )
    })

    describe('in-flight forms', () => {
      it('should add in-flight forms to array for table', () => {
        const mockYarGet = jest.fn().mockReturnValueOnce(['PRO-222'])
        const mockRequest = /** @type {Request<{ Params: HomepageParams }>} */ (
          /** @type {unknown} */ ({
            yar: {
              get: mockYarGet,
              clear: jest.fn()
            }
          })
        )
        const allForms = addInFlightForms(
          mockRequest,
          savedForms,
          'test-form',
          undefined
        )
        expect(mockYarGet).toHaveBeenCalledWith('inFlightForms:test-form:')
        expect(allForms).toHaveLength(4)
        expect(allForms[0].referenceNumber).toBe('PRO-222')
        expect(allForms[0].status).toBe(FormRowStatus.Processing)
      })

      it('should clear in-flight session key if all forms are no longer in-flight', () => {
        const mockYarGet = jest.fn().mockReturnValueOnce(['PRO-222'])
        const mockYarClear = jest.fn()
        const mockRequest = /** @type {Request<{ Params: HomepageParams }>} */ (
          /** @type {unknown} */ ({
            yar: {
              get: mockYarGet,
              clear: mockYarClear
            }
          })
        )
        const savedFormsCompleted = structuredClone(savedForms)
        savedFormsCompleted[0].referenceNumber = 'PRO-222'
        const allForms = addInFlightForms(
          mockRequest,
          savedFormsCompleted,
          'test-form',
          FormStatus.Draft
        )
        expect(allForms).toHaveLength(3)
        expect(allForms[0].referenceNumber).toBe('PRO-222')
        expect(allForms[0].status).toBe(FormRowStatus.InProgress)
        expect(mockYarGet).toHaveBeenCalledWith('inFlightForms:test-form:draft')
        expect(mockYarClear).toHaveBeenCalledTimes(1)
        expect(mockYarClear).toHaveBeenCalledWith(
          'inFlightForms:test-form:draft'
        )
      })

      it('should only read in-flight forms for the given slug and state', () => {
        const mockYarGet = jest.fn((key) =>
          key === 'inFlightForms:other-form:' ? ['PRO-333'] : undefined
        )
        const mockRequest = /** @type {Request<{ Params: HomepageParams }>} */ (
          /** @type {unknown} */ ({
            yar: {
              get: mockYarGet,
              clear: jest.fn()
            }
          })
        )
        const allForms = addInFlightForms(
          mockRequest,
          savedForms,
          'test-form',
          undefined
        )
        expect(allForms).toHaveLength(3)
        expect(allForms.map((form) => form.referenceNumber)).not.toContain(
          'PRO-333'
        )
      })
    })

    describe('when the access token is about to expire', () => {
      /** @type {Awaited<ReturnType<typeof session.start>>} */
      let headers

      beforeEach(async () => {
        headers = await session.start(identity, tokenSet(20))
      })

      it('refreshes the token before asking for the saved forms', async () => {
        jest.mocked(client.refreshTokenGrant).mockResolvedValue(
          /** @type {Awaited<ReturnType<typeof client.refreshTokenGrant>>} */ (
            /** @type {unknown} */ ({
              access_token: 'access-2',
              id_token: 'header.payload.signature-2',
              expires_in: 300,
              token_type: 'bearer',
              claims: () => ({ sub: SUB })
            })
          )
        )

        const response = await server.inject({
          method: 'GET',
          url: HOMEPAGE_URL,
          headers
        })

        expect(response.statusCode).toBe(StatusCodes.OK)
        expect(client.refreshTokenGrant).toHaveBeenCalledWith(
          expect.anything(),
          'refresh-1',
          expect.objectContaining({ resource: expect.any(String) })
        )
        expect(getFormRecords).toHaveBeenCalledWith(
          'access-2',
          fixtures.form.metadata.id,
          undefined
        )
        await expect(session.read(headers)).resolves.toMatchObject({
          accessToken: 'access-2',
          refreshToken: 'refresh-1'
        })
      })

      it('sends the citizen to sign in again when the provider refuses the refresh token', async () => {
        jest.mocked(client.refreshTokenGrant).mockRejectedValue(
          new client.ResponseBodyError('server responded with an error', {
            cause: { error: 'invalid_grant' },
            response: new Response(null, { status: 400 })
          })
        )

        const response = await server.inject({
          method: 'GET',
          url: HOMEPAGE_URL,
          headers
        })

        expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
        expect(response.headers.location).toBe(
          '/auth/sign-in?returnUrl=%2Fhomepage%2Ftest-form'
        )
        expect(getFormRecords).not.toHaveBeenCalled()
        await expect(session.read(headers)).resolves.toBeNull()
      })

      it('uses the current token, and keeps the tokens, when the provider cannot be reached', async () => {
        jest
          .mocked(client.refreshTokenGrant)
          .mockRejectedValue(new TypeError('fetch failed'))

        const response = await server.inject({
          method: 'GET',
          url: HOMEPAGE_URL,
          headers
        })

        expect(response.statusCode).toBe(StatusCodes.OK)
        expect(getFormRecords).toHaveBeenCalledWith(
          'access-1',
          fixtures.form.metadata.id,
          undefined
        )
        await expect(session.read(headers)).resolves.toMatchObject({
          accessToken: 'access-1',
          refreshToken: 'refresh-1'
        })
      })

      it('answers service unavailable when the token has expired and the provider cannot be reached', async () => {
        jest
          .mocked(client.refreshTokenGrant)
          .mockRejectedValue(new TypeError('fetch failed'))
        const expiredHeaders = await session.start(identity, tokenSet(-10))

        const response = await server.inject({
          method: 'GET',
          url: HOMEPAGE_URL,
          headers: expiredHeaders
        })

        expect(response.statusCode).toBe(StatusCodes.SERVICE_UNAVAILABLE)
        expect(getFormRecords).not.toHaveBeenCalled()
        await expect(session.read(expiredHeaders)).resolves.toMatchObject({
          refreshToken: 'refresh-1'
        })
      })

      it('does not refresh the token for a static asset', async () => {
        await server.inject({
          method: 'GET',
          url: '/stylesheets/application.css',
          headers
        })

        expect(client.refreshTokenGrant).not.toHaveBeenCalled()
        await expect(session.read(headers)).resolves.toMatchObject({
          accessToken: 'access-1'
        })
      })
    })

    it('sends the citizen to sign in again when their session has no tokens', async () => {
      const headers = await session.start(identity, null)

      const response = await server.inject({
        method: 'GET',
        url: HOMEPAGE_URL,
        headers
      })

      expect(response.statusCode).toBe(StatusCodes.MOVED_TEMPORARILY)
      expect(response.headers.location).toBe(
        '/auth/sign-in?returnUrl=%2Fhomepage%2Ftest-form'
      )
    })

    it.each([FormStatus.Draft, FormStatus.Live])(
      'asks only for the forms saved from the %s preview on its homepage',
      async (state) => {
        await renderResponse(server, {
          method: 'GET',
          url: `/homepage/preview/${state}/test-form`,
          auth: { strategy: 'citizen-session', credentials }
        })

        expect(getFormRecords).toHaveBeenCalledWith(
          'access-1',
          fixtures.form.metadata.id,
          state
        )
      }
    )

    it('shows a Continue link for each form in progress', async () => {
      jest.useFakeTimers({
        now: new Date('2026-09-01T09:00:00.000Z'),
        advanceTimers: true
      })
      jest.mocked(getFormRecords).mockResolvedValue(savedForms)

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      const table = container.getByRole('table')

      expect(
        within(table).getByRole('columnheader', { name: 'Actions' })
      ).toBeInTheDocument()

      // The reference number in each link name tells the links apart
      expect(
        within(table).getByRole('link', { name: 'Continue CCC-333' })
      ).toHaveAttribute('href', `/resume-form/${FORM_ID}/link-1`)
      expect(
        within(table).getByRole('link', { name: 'Continue AAA-111' })
      ).toHaveAttribute('href', `/resume-form/${FORM_ID}/link-2`)

      jest.useRealTimers()
    })

    it('names a Continue link by its saved time when the form has no reference number', async () => {
      jest.useFakeTimers({
        now: new Date('2026-09-01T09:00:00.000Z'),
        advanceTimers: true
      })
      jest.mocked(getFormRecords).mockResolvedValue([
        {
          magicLinkId: 'link-1',
          formTitle: 'test-form',
          createdAt: '2026-08-21T09:00:00.000Z',
          expireAt: '2026-09-12T09:00:00.000Z',
          status: FormRowStatus.InProgress
        }
      ])

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(
        container.getByRole('link', {
          name: 'Continue saved on 21 August 2026 at 10:00am'
        })
      ).toHaveAttribute('href', `/resume-form/${FORM_ID}/link-1`)

      jest.useRealTimers()
    })

    it('shows no Continue link for an expired form', async () => {
      jest.useFakeTimers({
        now: new Date('2026-09-14T09:00:00.000Z'),
        advanceTimers: true
      })
      jest.mocked(getFormRecords).mockResolvedValue(savedAndExpiredForms)

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      const table = container.getByRole('table')

      expect(
        within(table).getAllByRole('link', { name: /Continue/ })
      ).toHaveLength(2)
      expect(
        within(table).getByRole('link', { name: 'Continue AAA-111' })
      ).toHaveAttribute('href', `/resume-form/${FORM_ID}/link-2`)
      // link expired
      expect(
        within(table).queryByRole('link', { name: 'Continue EEE-444' })
      ).not.toBeInTheDocument()

      jest.useRealTimers()
    })

    it('shows the Actions column in Welsh on a Welsh homepage', async () => {
      jest.useFakeTimers({
        now: new Date('2026-09-01T09:00:00.000Z'),
        advanceTimers: true
      })
      jest.mocked(getFormRecords).mockResolvedValue(savedForms)
      jest.mocked(getFormDefinition).mockResolvedValue({
        ...fixtures.form.definition,
        metadata: { translations: { cy: {} } }
      })

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: `${HOMEPAGE_URL}?language=cy`,
        auth: { strategy: 'citizen-session', credentials }
      })

      const table = container.getByRole('table')

      expect(
        within(table).getByRole('columnheader', { name: 'Camau' })
      ).toBeInTheDocument()
      expect(
        within(table).getByRole('link', { name: 'Parhau CCC-333' })
      ).toBeInTheDocument()

      jest.useRealTimers()
    })

    it('says so plainly when the citizen has saved nothing, rather than showing an empty table', async () => {
      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(container.queryByRole('table')).not.toBeInTheDocument()
      expect(
        container.getByText('You have no forms in progress.')
      ).toBeInTheDocument()
    })
  })

  describe('linking earlier submissions', () => {
    /**
     * Makes the form of the homepage one of the allowed forms, set at the top
     * of this file
     * @param {string} formId
     */
    function useAllowedForm(formId) {
      jest
        .mocked(getFormMetadata)
        .mockResolvedValue({ ...fixtures.form.metadata, id: formId })
    }

    it('links the earlier submissions of an allowed form before it lists the saved forms', async () => {
      useAllowedForm('allowed-form-with-name')
      jest.mocked(linkSubmissionsToUser).mockResolvedValue({ linked: 1 })
      jest.mocked(getFormRecords).mockResolvedValue(savedForms)
      const info = jest.spyOn(logger, 'info').mockImplementation()

      const { container } = await renderResponse(server, {
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(linkSubmissionsToUser).toHaveBeenCalledWith(
        'access-1',
        'allowed-form-with-name'
      )
      expect(
        jest.mocked(linkSubmissionsToUser).mock.invocationCallOrder[0]
      ).toBeLessThan(jest.mocked(getFormRecords).mock.invocationCallOrder[0])
      expect(info).toHaveBeenCalledWith(
        `[linkSubmissions] Linked 1 earlier submissions of form allowed-form-with-name (possible form name 'Test form') to the account of the citizen`
      )
      expect(container.getByRole('table')).toBeInTheDocument()
    })

    it('links the earlier submissions of an allowed form from a preview homepage', async () => {
      useAllowedForm('allowed-form-with-no-name')
      jest.mocked(linkSubmissionsToUser).mockResolvedValue({ linked: 0 })

      const response = await server.inject({
        method: 'GET',
        url: `/homepage/preview/${FormStatus.Draft}/test-form`,
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(response.statusCode).toBe(StatusCodes.OK)
      expect(linkSubmissionsToUser).toHaveBeenCalledWith(
        'access-1',
        'allowed-form-with-no-name'
      )
    })

    it('does not link the submissions of a form that is not allowed', async () => {
      // The form of the fixtures is not one of the allowed forms
      const response = await server.inject({
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      expect(response.statusCode).toBe(StatusCodes.OK)
      expect(linkSubmissionsToUser).not.toHaveBeenCalled()
      expect(getFormRecords).toHaveBeenCalled()
    })

    it.each([
      ['a name', 'allowed-form-with-name', ` (possible form name 'Test form')`],
      ['an empty name', 'allowed-form-with-empty-name', ''],
      ['a null name', 'allowed-form-with-null-name', ''],
      ['no name', 'allowed-form-with-no-name', '']
    ])(
      'logs a warning and still shows the homepage when the link fails, for an allowed form with %s',
      async (_name, formId, formNameNote) => {
        useAllowedForm(formId)
        const error = new Error('Could not link')
        jest.mocked(linkSubmissionsToUser).mockRejectedValue(error)
        jest.mocked(getFormRecords).mockResolvedValue(savedForms)
        const warn = jest.spyOn(logger, 'warn').mockImplementation()

        const { response, container } = await renderResponse(server, {
          method: 'GET',
          url: HOMEPAGE_URL,
          auth: { strategy: 'citizen-session', credentials }
        })

        expect(response.statusCode).toBe(StatusCodes.OK)
        expect(warn).toHaveBeenCalledWith(
          error,
          `[linkSubmissions] Could not link the earlier submissions of form ${formId}${formNameNote} to the account of the citizen`
        )
        expect(getFormRecords).toHaveBeenCalled()
        expect(container.getByRole('table')).toBeInTheDocument()
        expect(container.queryByText(/problem/i)).not.toBeInTheDocument()
      }
    )
  })

  describe('page width', () => {
    it('gives the homepage the room its table needs, and leaves other pages alone', async () => {
      const homepage = await server.inject({
        method: 'GET',
        url: HOMEPAGE_URL,
        auth: { strategy: 'citizen-session', credentials }
      })

      // On the body, so the header, navigation, content and footer all move
      // together rather than leaving a seam
      expect(homepage.payload).toContain('app-page--wide')

      const otherPage = await server.inject({
        method: 'GET',
        url: NO_AUTH_URL
      })

      expect(otherPage.payload).not.toContain('app-page--wide')
    })
  })
})

/**
 * @import { Request, Server } from '@hapi/hapi'
 * @import { HomepageParams } from '~/src/server/routes/homepage.js'
 * @import { SavedForm } from '~/src/server/services/submissionService.js'
 */
