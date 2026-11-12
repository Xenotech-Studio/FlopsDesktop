'use strict';

// Current executors own Electron callbacks. Legacy override executors also own
// their UI; raw CDP observations never prove native presentation was suppressed.
function dialogForCard(dialog) {
  return ['electron', 'override'].includes(dialog?.via) ? dialog : null;
}

module.exports = { dialogForCard };
