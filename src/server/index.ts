import http from 'node:http'
import https from 'node:https'
import { join, parse } from 'path'

import plugin, { CURRENT_PAGE_PATH_KEY } from '@defra/forms-engine-plugin'
import { checkFormStatus } from '@defra/forms-engine-plugin/engine/helpers.js'
import { FormModel } from '@defra/forms-engine-plugin/engine/models/FormModel.js'
import { type AnyFormRequest } from '@defra/forms-engine-plugin/engine/types.js'
import {
  type FormContext,
  type FormRequestPayload,
  type FormResponseToolkit,
  type OnRequestCallback,
  type PluginOptions
} from '@defra/forms-engine-plugin/types'
import { type FormDefinition } from '@defra/forms-model'
import { Engine as CatboxMemory } from '@hapi/catbox-memory'
import { Engine as CatboxRedis } from '@hapi/catbox-redis'
import hapi, {
  type Request,
  type ResponseToolkit,
  type ServerOptions
} from '@hapi/hapi'
import inert from '@hapi/inert'
import Scooter from '@hapi/scooter'
import Wreck from '@hapi/wreck'
import blipp from 'blipp'

import { config } from '~/src/config/index.js'
import { CITIZEN_SESSION } from '~/src/server/auth/scheme.js'
import { requestLogger } from '~/src/server/common/helpers/logging/request-logger.js'
import {
  addReferenceNumberToLogContext,
  requestTracing
} from '~/src/server/common/helpers/logging/request-tracing.js'
import { buildRedisClient } from '~/src/server/common/helpers/redis-client.js'
import { FORM_PREFIX, SAVE_AND_EXIT_PAYLOAD } from '~/src/server/constants.js'
import { FeedbackPageController } from '~/src/server/plugins/FeedbackPageController.js'
import { SummaryPageWithConfirmationEmailController } from '~/src/server/plugins/SummaryPageWithConfirmationEmailController.js'
import pluginAuth from '~/src/server/plugins/auth.js'
import { configureBlankiePlugin } from '~/src/server/plugins/blankie.js'
import { configureCrumbPlugin } from '~/src/server/plugins/crumb.js'
import pluginEmailChangedNotification from '~/src/server/plugins/emailChangedNotification.js'
import pluginErrorPages from '~/src/server/plugins/errorPages.js'
import { context } from '~/src/server/plugins/nunjucks/context.js'
import { paths } from '~/src/server/plugins/nunjucks/environment.js'
import { plugin as pluginViews } from '~/src/server/plugins/nunjucks/index.js'
import pluginOidcClient from '~/src/server/plugins/oidc-client.js'
import pluginPulse from '~/src/server/plugins/pulse.js'
import pluginRouter from '~/src/server/plugins/router.js'
import pluginSession from '~/src/server/plugins/session.js'
import { prepareSecureContext } from '~/src/server/secure-context.js'
import * as formsService from '~/src/server/services/formsService.js'
import { createOutputService } from '~/src/server/services/outputService.js'
import {
  generateReferenceNumber,
  persistFiles,
  submit
} from '~/src/server/services/submissionService.js'
import { type RouteConfig } from '~/src/server/types.js'
import {
  formRequiresAuthentication,
  resolveLanguage
} from '~/src/server/utils/utils.js'

Wreck.agents = {
  http: http.globalAgent,
  https: https.globalAgent,
  httpsAllowUnauthorized: https.globalAgent
}

const BASE_URL = config.get('baseUrl')

const serverOptions = (): ServerOptions => {
  const serverOptions: ServerOptions = {
    debug: { request: [`${config.get('isDevelopment')}`] },
    port: config.get('port'),
    router: {
      stripTrailingSlash: true
    },
    routes: {
      validate: {
        options: {
          abortEarly: false
        }
      },
      security: {
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: false
        },
        xss: 'enabled',
        noSniff: true,
        xframe: true
      }
    },
    cache: [
      {
        name: 'session',
        engine: config.get('isTest')
          ? new CatboxMemory()
          : new CatboxRedis({
              client: buildRedisClient()
            })
      }
    ]
  }

  return serverOptions
}

export async function getForm(importPath: string) {
  const { ext } = parse(importPath)

  const attributes: ImportAttributes = {
    type: ext === '.json' ? 'json' : 'module'
  }

  const formImport = import(importPath, { with: attributes }) as Promise<{
    default: FormDefinition
  }>

  const { default: definition } = await formImport
  return definition
}

export const onRequest: OnRequestCallback = (request, h, context) => {
  // Log the form reference number on every request, including those redirected to sign in
  addReferenceNumberToLogContext(request, h, context)

  const model = request.app.model

  if (!model) {
    return h.continue
  }

  const requiresAuth = formRequiresAuthentication(model.def)

  if (!requiresAuth) {
    return h.continue
  }

  const { auth } = request

  if (auth.isAuthenticated && auth.strategy === CITIZEN_SESSION) {
    return h.continue
  }

  const url = new URL(`/signin-required/${request.params.slug}`, BASE_URL)
  url.searchParams.append('returnUrl', `${request.path}${request.url.search}`)

  // Redirect to the path and query only, so it stays relative and the citizen
  // stays on the host they arrived on, such as the internal domain. BASE_URL is
  // a base for the builder only; its host is dropped.
  return h.redirect(`${url.pathname}${url.search}`).takeover()
}

export const configureEnginePlugin = async ({
  formFileName,
  formFilePath
}: RouteConfig = {}): Promise<
  [
    { plugin: typeof plugin; options: PluginOptions },
    { routes: { prefix: string } }
  ]
> => {
  const services = {
    formsService,
    // Calls the submission API through the runner's HTTP client, which carries the log context
    formSubmissionService: { persistFiles, submit },
    outputService: createOutputService()
  }

  let model: FormModel | undefined

  if (formFileName && formFilePath) {
    // used for test where we want to test a single form definition
    const definition = await getForm(join(formFilePath, formFileName))
    const { name } = parse(formFileName)

    const initialBasePath = `${FORM_PREFIX}/${name}`

    model = new FormModel(definition, { basePath: initialBasePath }, services, {
      // Custom controllers
      SummaryPageWithConfirmationEmailController,
      FeedbackPageController
    })
  }

  const pluginObject = {
    plugin,
    options: {
      cache: 'session',
      nunjucks: {
        baseLayoutPath: 'layout.html',
        paths: [
          ...paths,
          join(config.get('appDir'), 'views', 'custom-engine-views')
        ]
      },
      model,
      services,
      viewContext: context,
      baseUrl: config.get('baseUrl'),
      onRequest,
      saveAndExit: (
        request: FormRequestPayload,
        h: FormResponseToolkit,
        _context: FormContext
      ) => {
        const { params, yar } = request
        const { slug } = params
        const { isPreview, state } = checkFormStatus(params)

        // Payload from current page without crumb and action
        // (in case current page is not saved to state yet i.e. only partially completed)
        const pagePayload = {
          ...request.payload,
          crumb: undefined,
          action: undefined,
          [CURRENT_PAGE_PATH_KEY]: request.url.pathname
        }

        yar.flash(SAVE_AND_EXIT_PAYLOAD, pagePayload, true)

        return h.redirect(
          !isPreview
            ? `/save-and-exit/${slug}`
            : `/save-and-exit/${slug}/${state}`
        )
      },
      controllers: {
        // Custom controllers
        SummaryPageWithConfirmationEmailController,
        FeedbackPageController
      },
      ordnanceSurveyApiKey: config.get('ordnanceSurveyApiKey'),
      ordnanceSurveyApiSecret: config.get('ordnanceSurveyApiSecret'),
      getLanguage: (request: AnyFormRequest) =>
        resolveLanguage(request.query, request.yar),
      generateReferenceNumber
    }
  }
  const routeOptions = {
    routes: { prefix: FORM_PREFIX }
  }

  return [pluginObject, routeOptions]
}

export async function createServer(routeConfig?: RouteConfig) {
  const server = hapi.server(serverOptions())

  await server.register(requestLogger)
  await server.register(requestTracing)

  if (config.get('isProduction')) {
    prepareSecureContext(server)
  }

  const pluginEngine = await configureEnginePlugin(routeConfig)
  const pluginCrumb = configureCrumbPlugin(routeConfig)
  const pluginBlankie = configureBlankiePlugin()

  await server.register(pluginSession)

  if (config.get('useSignInFeature')) {
    await server.register(pluginOidcClient)
    await server.register(pluginAuth)
    await server.register(pluginEmailChangedNotification)
  }

  await server.register(pluginPulse)
  await server.register(inert)
  await server.register(Scooter)
  await server.register(pluginBlankie)
  await server.register(pluginCrumb)

  server.ext('onPreResponse', (request: Request, h: ResponseToolkit) => {
    const { response } = request

    if ('isBoom' in response) {
      return h.continue
    }

    // Prevent search engine indexing
    response.header('x-robots-tag', 'noindex, nofollow')

    // Disable cache to ensure back/foward navigation updates progress
    if (
      !request.path.startsWith('/javascripts/') &&
      !request.path.startsWith('/stylesheets/') &&
      !request.path.startsWith('/assets/')
    ) {
      response.header('cache-control', 'no-store')
    }

    return h.continue
  })

  await server.register(pluginViews)
  await server.register(...pluginEngine)
  await server.register(pluginRouter)
  await server.register(pluginErrorPages)

  if (config.get('cdpEnvironment') === 'local') {
    await server.register(blipp)
  }

  server.state('cookieConsent', {
    ttl: 365 * 24 * 60 * 60 * 1000, // 1 year in ms
    clearInvalid: true,
    isHttpOnly: false,
    isSecure: config.get('isProduction'),
    path: '/',
    isSameSite: 'Lax',
    encoding: 'none' // handle this inside the application so we can share frontend/backend cookie modification
  })

  return server
}
