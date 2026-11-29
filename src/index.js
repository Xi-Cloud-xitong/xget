/**
 * Xget - High-performance acceleration engine for developer resources
 * Copyright (C) Xi Xu
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

/**
 * Default entry for the Aliyun ESA build.
 *
 * The real entry point is `adapters/esa/index.js`, because ESA calls
 * `fetch(request, context, env)` while the Workers entry called
 * `fetch(request, env, ctx)`. This module re-exports the ESA adapter so that
 * pointing a deploy tool at `src/index.js` can never silently install the wrong
 * argument order.
 */

export { default, handleRequest } from '../adapters/esa/index.js';
