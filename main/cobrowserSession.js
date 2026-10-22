const { session } = require('electron');

// Page navigation, proxy configuration and icon transport must share a session.
const BROWSER_PARTITION = 'persist:flopsbrowser';
const getBrowserSession = () => session.fromPartition(BROWSER_PARTITION);
module.exports = { BROWSER_PARTITION, getBrowserSession };
