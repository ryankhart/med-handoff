// JSON API routes, one file per area in ./routes. Each handler gets (req, res, { params, query,
// body, auth }) and returns a value to send as JSON, or throws HttpError.

import { register as account } from './routes/account.js';
import { register as push } from './routes/push.js';
import { register as household } from './routes/household.js';
import { register as people } from './routes/people.js';
import { register as medicines } from './routes/medicines.js';
import { register as doses } from './routes/doses.js';
import { register as careLog } from './routes/care-log.js';
import { register as supplies } from './routes/supplies.js';
import { register as reports } from './routes/reports.js';

export { parseOrder } from './routes/helpers.js';

export function registerApi(r, ctx) {
  for (const register of [account, push, household, people, medicines, doses, careLog, supplies, reports]) register(r, ctx);
}
