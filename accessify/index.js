import { requestCMP } from '../cmp.js';
import { log } from '../logger.js';
import { defaultMapping } from './tokenConfig.js';

export default class Accessify {
  constructor(token) {
    this.token = token;
  }
  get baseURL() {
    return `${process.env.ACCESSIFY_URL}/value`;
  }
  get publicURL() {
    return `${process.env.ACCESSIFY_PUBLIC_URL || process.env.ACCESSIFY_URL}/value`;
  }
  async store(key, value, mimeType = 'text/html', { expiresAtEpochSeconds } = {}) {
    const data = { value, mimeType };
    if (expiresAtEpochSeconds) {
      // accessify's docs show ttl as a plain epoch number, but accessify writes it into its
      // DynamoDB item unconverted, so it has to be a DynamoDB number attribute. A plain
      // number is rejected, and the whole write fails.
      data.ttl = { N: String(expiresAtEpochSeconds) };
    }
    await requestCMP('accessifyStore', {
      method: 'put',
      url: `${this.baseURL}/${key}`,
      data,
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.token}` },
    });
    return `${this.publicURL}/${key}`;
  }
  async getData(key) {
    const response = await requestCMP('accessifyGet', {
      method: 'get',
      url: `${this.baseURL}/${key}`,
      headers: { 'Authorization': `Bearer ${this.token}` },
    }, { expectedFailureStatuses: [404] });
    return response.data;
  }
  /*
  Log a failed lookup at a level matching its severity: a 404 means the key is not
  set, an expected condition the caller recovers from, and is logged at debug; any
  other failure is logged at error. `fallbackDescription` names the value used
  instead and completes the message.
  */
  _logLookupFailure(key, err, fallbackDescription) {
    const isMissing = err.response?.status === 404;
    const logger = log();
    const logAtLevel = isMissing ? logger.debug : logger.error;
    logAtLevel.call(
      logger,
      {err, key, status: err.response?.status},
      `accessify key '${key}' ${isMissing ? 'not set' : 'could not be read'}, ${fallbackDescription}`
    );
  }
  async getConfig() {
    try {
      const config = await this.getData('_config');
      return config;
    } catch (err) {
      this._logLookupFailure('_config', err, 'using environment values');
      return {};
    }
  }
  async getContentTypeMapping() {
    try {
      const config = await this.getData('_content_type');
      return config;
    } catch (err) {
      this._logLookupFailure('_content_type', err, 'falling back to the bundled default mapping');
      return defaultMapping;
    }
  }
};
