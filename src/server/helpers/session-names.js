export const sessionNames = {
  validationFailure: {
    deleteSavedForm: /** @type {const} */ ('deleteSavedFormValidationFailure')
  },
  successNotification: /** @type {const} */ ('successNotification'),
  // Shown once by the layout on the next page the citizen sees (see
  // src/server/plugins/emailChangedNotification.ts)
  emailChangedNotification: /** @type {const} */ ('emailChangedNotification'),
  inFlightForms: /** @type {const} */ ('inFlightForms')
}
