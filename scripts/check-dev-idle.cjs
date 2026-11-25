'use strict';
if (process.platform === 'darwin') {
  try { require('./dev-app.cjs').assertNoSharedRuntime(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
