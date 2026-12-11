import 'dotenv/config';
import { parseAllowedShareHosts } from './security/allowed-hosts.js';

export const config = {
  port: parseInt(process.env['PORT'] ?? '3000', 10),
  /** Host names that invite links may point to; empty = any public host. */
  allowedShareHosts: parseAllowedShareHosts(process.env['ALLOWED_SHARE_HOSTS']),
};
