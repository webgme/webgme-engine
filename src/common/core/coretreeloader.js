/*globals define*/
/*eslint-env node, browser*/

/**
 * @author kecso / https://github.com/kecso
 */

define(['common/core/CoreAssert', 'common/core/tasync'], function (ASSERT, TASYNC) {
    'use strict';

    // [ms] traverse works at most this long before it lets other events run
    var MAX_BLOCKING_TIME = 10,
        letOthersRun = typeof setImmediate === 'function' ? setImmediate : function (fn) {
            setTimeout(fn, 0);
        };

    var CoreTreeLoader = function (innerCore, options) {
        ASSERT(typeof options === 'object');
        ASSERT(typeof options.globConf === 'object');
        ASSERT(typeof options.logger !== 'undefined');

        var logger = options.logger,
            self = this,
            key;

        for (key in innerCore) {
            this[key] = innerCore[key];
        }

        logger.debug('initialized CoreTreeLoader');

        //<editor-fold=Helper Functions>
        function loadSubTree(root, own) {
            var loadSubTrees = function (nodes) {
                    for (var i = 0; i < nodes.length; i++) {
                        nodes[i] = self.loadSubTree(nodes[i], own);
                    }
                    return TASYNC.lift(nodes);

                },
                childLoading = own === true ? self.loadOwnChildren : self.loadChildren;
            return TASYNC.call(function (children) {
                if (children.length < 1) {
                    return [root];
                } else {
                    return TASYNC.call(function (subArrays) {
                        var nodes = [],
                            i;
                        for (i = 0; i < subArrays.length; i++) {
                            nodes = nodes.concat(subArrays[i]);
                        }
                        nodes.unshift(root);
                        return nodes;
                    }, loadSubTrees(children));
                }
            }, childLoading(root));
        }

        //</editor-fold>

        //<editor-fold=Added Methods>
        this.loadTree = function (rootHash) {
            return TASYNC.call(self.loadSubTree, self.loadRoot(rootHash));
        };

        this.loadSubTree = function (root) {
            return loadSubTree(root, false);
        };

        this.loadOwnSubTree = function (root) {
            return loadSubTree(root, true);
        };

        function traverse(root, options, visitFn, callback) {
            ASSERT(self.isValidNode(root) && typeof visitFn === 'function' && typeof callback === 'function');

            var loadQueue = [],
                ongoingVisits = 0,
                error = null,
                projectRoot = self.getRoot(root),
                visitQueue = [],
                lastYield = Date.now(),
                isProceeding = false,
                isScheduled = false,
                isFinished = false,
                addToQueue,
                schedule,
                loadByPath = TASYNC.unwrap(self.loadByPath),
                extendLoadQueue = function (node) {
                    var keys = self.getChildrenPaths(node),
                        i;

                    if (self.getPath(node) !== self.getPath(root)) {
                        for (i = 0; i < keys.length; i += 1) {
                            addToQueue.call(loadQueue, keys[i]);
                        }
                    }

                },
                visitNext = function (err) {
                    error = error || err;
                    ongoingVisits -= 1;
                    if (error && options.stopOnError) {
                        loadQueue = [];
                    }
                    schedule();
                },
                nodeLoaded = function (err, node) {
                    error = error || err;
                    if (!err && node) {
                        extendLoadQueue(node);
                    }

                    if (!node) {
                        visitNext(err);
                    } else {
                        visitFn(node, visitNext);
                    }
                },
                loadNode = function (path) {
                    var loading = {isLoaded: false, err: null, node: null};

                    // Nodes are visited in the order their loading started, whichever arrives first.
                    visitQueue.push(loading);
                    loadByPath(projectRoot, path, function (err, node) {
                        loading.isLoaded = true;
                        loading.err = err;
                        loading.node = node;
                        schedule();
                    });
                },
                canVisit = function () {
                    return visitQueue.length > 0 && visitQueue[0].isLoaded;
                },
                canLoad = function () {
                    return loadQueue.length > 0 && ongoingVisits < options.maxParallelLoad &&
                        (!error || options.stopOnError === false);
                },
                proceed = function () {
                    var loading;

                    isScheduled = false;
                    isProceeding = true;
                    while (Date.now() - lastYield < MAX_BLOCKING_TIME && (canVisit() || canLoad())) {
                        if (canVisit()) {
                            loading = visitQueue.shift();
                            nodeLoaded(loading.err, loading.node);
                        } else {
                            ongoingVisits += 1;
                            loadNode(loadQueue.shift());
                        }
                    }
                    isProceeding = false;

                    if (loadQueue.length === 0 && ongoingVisits === 0) {
                        if (!isFinished) {
                            isFinished = true;
                            callback(error);
                        }
                    } else if (canVisit() || canLoad()) {
                        // Out of time.
                        schedule();
                    }
                };

            schedule = function () {
                if (isProceeding || isScheduled) {
                    return;
                }

                isScheduled = true;
                if (Date.now() - lastYield < MAX_BLOCKING_TIME) {
                    // Never from inside a visit: it goes on once the caller has returned.
                    Promise.resolve().then(proceed);
                } else {
                    // A client or a server has to answer its heartbeats while a large tree is traversed.
                    letOthersRun(function () {
                        lastYield = Date.now();
                        proceed();
                    });
                }
            };

            options = options || {};
            options.maxParallelLoad = options.maxParallelLoad || 100; //the amount of nodes we preload
            options.excludeRoot = options.excludeRoot === true || false;
            options.stopOnError = options.stopOnError === false ? false : true;

            if (options.order === 'DFS') {
                addToQueue = loadQueue.unshift;
            } else {
                addToQueue = loadQueue.push;
            }

            if (options.maxParallelLoad < 1 || options.order === 'DFS') {
                options.maxParallelLoad = 1;
            }

            loadQueue = self.getChildrenPaths(root);

            if (options.excludeRoot === false) {
                loadQueue.unshift(self.getPath(root));
            }

            schedule();
        }

        this.traverse = TASYNC.wrap(traverse);
        //</editor-fold>
    };

    return CoreTreeLoader;
});
