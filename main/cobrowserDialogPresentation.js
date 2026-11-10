'use strict';

// CDP observes native JavaScript dialogs; Page.enable does NOT suppress Electron's
// native sheet. Only our synchronous override owns presentation. Keep raw CDP
// state for agent dialog.handle / relay, but never draw a second confirmation UI.
function dialogForCard(dialog) {
  return dialog?.via === 'override' ? dialog : null;
}

module.exports = { dialogForCard };
