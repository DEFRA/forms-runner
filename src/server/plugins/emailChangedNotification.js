import { StatusCodes } from 'http-status-codes'

import { sessionNames } from '~/src/server/helpers/session-names.js'

/**
 * The source of a view response, which vision renders after onPreResponse.
 * Its context is merged over the view context of the server.
 * @typedef {object} ViewSource
 * @property {Record<string, unknown> | null} [context] - the view context
 */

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
 * @param {Request} request
 * @param {ResponseToolkit} h
 */
function addEmailChangedNotification(request, h) {
  const { response } = request

  if ('isBoom' in response && response.isBoom) {
    return h.continue
  }

  const view = /** @type {ResponseObject} */ (response)

  // Vision sets the variety to 'view', which hapi's types do not list
  const variety = /** @type {string} */ (view.variety)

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
    const source = /** @type {ViewSource} */ (view.source)
    source.context = { ...source.context, emailChangedNotification: message }
  }

  return h.continue
}

export default /** @satisfies {ServerRegisterPluginObject<void>} */ ({
  plugin: {
    name: 'email-changed-notification',
    dependencies: ['@hapi/yar'],
    /**
     * @param {Server} server
     */
    register(server) {
      server.ext('onPreResponse', addEmailChangedNotification, {
        before: ['@hapi/yar']
      })
    }
  }
})

/**
 * @import { Request, ResponseObject, ResponseToolkit, Server, ServerRegisterPluginObject } from '@hapi/hapi'
 */
