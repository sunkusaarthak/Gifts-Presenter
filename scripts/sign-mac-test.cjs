const { signAsync } = require('@electron/osx-sign');

// Seal the finished bundle on the Mac runner, including Electron's nested helpers.
// Private tester builds use a local signature and have no notarization ticket.
exports.sign = (options) => signAsync({
  ...options,
  identity: '-',
  identityValidation: false,
  preAutoEntitlements: false,
  optionsForFile: (file) => ({
    ...options.optionsForFile(file),
    timestamp: 'none',
  }),
});
