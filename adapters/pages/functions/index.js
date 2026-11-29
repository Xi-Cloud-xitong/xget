/**
 * Xget - High-performance acceleration engine for developer resources
 * Copyright (C) Xi Xu
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * EdgeOne root route.
 *
 * EdgeOne registers `functions/index.js` as the route for `/`, and `[[path]]`
 * only matches one or more path segments. The landing page served on `/` is
 * therefore only reachable when this module exists; it re-exports the catch-all
 * handler so both routes share a single implementation.
 */

import { onRequest } from './[[path]].js';

export { onRequest };

export default onRequest;
