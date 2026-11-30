/* eslint-disable @typescript-eslint/unified-signatures */

import { type FormModel } from '@defra/forms-engine-plugin/engine/models/index.js'
import { type ValidationFailure } from '@defra/forms-model'
import { type Plugin } from '@hapi/hapi'
import { type ServerYar, type Yar } from '@hapi/yar'
import { type Configuration } from 'openid-client'
import { type Logger } from 'pino'

import { type SAVE_AND_EXIT_PAYLOAD } from '~/src/server/constants.js'
import { type sessionNames } from '~/src/server/helpers/session-names.js'
import { type CONFIRM_DELETE_NAME } from '~/src/server/routes/delete-form.js'
import { type CacheService } from '~/src/server/services/index.js'

declare module '@hapi/hapi' {
  // Here we are decorating Hapi interface types with
  // props from plugins which doesn't export @types

  // The citizen-session scheme puts the signed-in identity and the tokens
  // straight on request.auth.credentials, so this is the credentials shape
  // for every authenticated request in the app. A request is authenticated
  // only while the access token has not expired.
  interface AuthCredentials {
    iss: string
    sub: string
    email: string
    accessToken: string
    accessTokenExpiresAt: number
    refreshToken: string
    idToken: string
  }

  interface PluginProperties {
    crumb: {
      generate?: (request: Request) => string
    }
  }

  interface PluginsStates {
    blankie?: {
      nonces?: {
        script?: string
        style?: string
      }
    }
  }

  interface Request {
    logger: Logger
    yar: Yar
  }

  interface RequestApplicationState {
    model?: FormModel
    language?: string
  }

  interface Server {
    logger: Logger
    yar: ServerYar
  }

  interface ServerApplicationState {
    model?: FormModel
    models: Map<string, { model: FormModel; updatedAt: Date }>
    oidc: {
      getConfig: () => Promise<Configuration>
    }
  }
}

declare module '@hapipal/schmervice' {
  interface RegisteredServices {
    cacheService: CacheService
  }

  interface SchmerviceDecorator {
    (all?: boolean): RegisteredServices
    (namespace?: string[]): RegisteredServices
  }
}

declare module '@hapi/scooter' {
  declare const hapiScooter: {
    plugin: Plugin
  }

  export = hapiScooter
}

declare module 'blankie' {
  declare const blankie: {
    plugin: Plugin<Record<string, boolean | string | string[]>>
  }

  export = blankie
}

declare module 'blipp' {
  declare const blipp: {
    plugin: Plugin
  }

  export = blipp
}

declare module 'hapi-pulse' {
  declare const hapiPulse: {
    plugin: Plugin<{
      timeout: number
    }>
  }

  export = hapiPulse
}

declare module '@hapi/yar' {
  // Export known validation session keys
  type ValidationSession = (typeof sessionNames)['validationFailure']
  export type ValidationSessionKey = ValidationSession[keyof ValidationSession]

  interface YarFlashes {
    [SAVE_AND_EXIT_PAYLOAD]: object
    [sessionNames.successNotification]: string
    [sessionNames.emailChangedNotification]: string
    [sessionNames.validationFailure.deleteSavedForm]: ValidationFailure<{
      [CONFIRM_DELETE_NAME]: boolean
    }>
  }

  // Why the session holds each of these is on the `Identity`, `TokenSet`
  // and `SignInTransaction` typedefs in src/server/auth/accountSession.js,
  // which is the only place that reads or writes them.
  interface YarValues {
    citizen: {
      iss: string
      sub: string
      email: string
    }
    'auth:tokens': {
      accessToken: string
      accessTokenExpiresAt: number
      refreshToken: string
      idToken: string
    }
    'auth:signInTransaction': {
      state: string
      nonce: string
      codeVerifier: string
      returnUrl: string
      redirectUri: string
    }
  }
}
