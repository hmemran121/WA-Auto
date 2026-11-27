/**
 * route-introspection.js — lists all routes of an Express 4 app (incl. mounted routers).
 * Used by the route-permission coverage test and scripts/dev/list-routes.js.
 */
'use strict';

/** Recovers the mount path of a router layer from its regexp (Express 4 internals). */
const mountPathOf = (layer) => {
    if (layer.path) return layer.path;
    const src = layer.regexp && layer.regexp.source;
    if (!src || src === '^\\/?(?=\\/|$)') return '';
    return src
        .replace(/^\^/, '')
        .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
        .replace(/\\\//g, '/');
};

/**
 * @param {import('express').Application} app
 * @returns {{ method: string, path: string }[]}
 */
const collectRoutes = (app) => {
    const out = [];
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
                for (const method of Object.keys(layer.route.methods)) {
                    for (const p of paths) out.push({ method: method.toUpperCase(), path: `${prefix}${p}` });
                }
            } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
                walk(layer.handle.stack, `${prefix}${mountPathOf(layer)}`);
            }
        }
    };
    walk(app._router.stack, '');
    return out;
};

module.exports = { collectRoutes };
