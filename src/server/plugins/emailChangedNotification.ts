import {
  type Request,
  type ResponseObject,
  type ResponseToolkit,
  type ServerRegisterPluginObject
} from '@hapi/hapi'
import { StatusCodes } from 'http-status-codes'

import { sessionNames } from '~/src/server/helpers/session-names.js'

/**
 * The source of a view response, which vision renders after onPreResponse.
 * Its context is merged over the view context of the server.
 */
interface ViewSource {
  context?: Record<string, unknown> | null
}

/**
 * Gives the message that the sign-in callback keeps after an account
 * recovery ("Your email address has been changed to ...") to the first page
 * the citizen sees. The layout shows it in a success banner above the page
 * content.
 *
 * The citizen can be sent through redirects before they see a page, for
 * example the callback and then `/via-homepage`, so the message is only
 * taken from the session for a page view (a view response with 200). Taking
 * it removes it from the session, so it is shown once.
 *
 * Vision renders the view after onPreResponse, and yar saves the session in
 * its own onPreResponse, so this runs before yar's.
 */
function addEmailChangedNotification(request: Request, h: ResponseToolkit) {
  const { response } = request

  if ('isBoom' in response && response.isBoom) {
    return h.continue
  }

  const view = response as ResponseObject

  // Vision sets the variety to 'view', which hapi's types do not list
  const variety = view.variety as string

  if (variety !== 'view' || view.statusCode !== StatusCodes.OK.valueOf()) {
    return h.continue
  }

  // Reading the flash removes every message from the session. A second
  // recovery before a page is shown replaces the email address, so the
  // newest is shown.
  const message = request.yar
    .flash(sessionNames.emailChangedNotification)
    .at(-1)

  if (message) {
    const source = view.source as ViewSource
    source.context = { ...source.context, emailChangedNotification: message }
  }

  return h.continue
}

export default {
  plugin: {
    name: 'email-changed-notification',
    dependencies: ['@hapi/yar'],
    register(server) {
      server.ext('onPreResponse', addEmailChangedNotification, {
        before: ['@hapi/yar']
      })
    }
  }
} satisfies ServerRegisterPluginObject<void>
