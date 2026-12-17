/*eslint-env node, mocha*/
/**
 * Integration tests for set-following territory patterns (`sets: <number>` and
 * `sets: { [setName]: <number> }`), cumulative wave-batched `loadPaths` loading,
 * and nested set-owner `update` notifications via `SetCore.delMember*`.
 */
var path = require('path'),
    Q = require('q'),
    testFixture = require('../../../_globals.js');

describe('client territory set patterns', function () {
    'use strict';

    var WebGME = testFixture.WebGME,
        expect = testFixture.expect,
        memoryAuthPath = path.join(__dirname, '../../../../src/server/middleware/auth/memorygmeauth'),
        Core = testFixture.requirejs('common/core/core'),
        CORE_CONSTANTS = testFixture.requirejs('common/core/constants'),
        browserStorage,
        nodeStorage,
        originalGetStorage,
        hadWindow = Object.hasOwn(global, 'window'),
        originalWindow = global.window,
        Client,
        gmeConfig,
        server,
        client,
        writerClient,
        writerUi,
        projectName = 'territorySetsProject',
        projectId,
        nodes;

    function createClient(port, cacheSize) {
        var cfg = testFixture.getGmeConfig();
        cfg.server.port = port;
        cfg.storage.database.type = 'memory';
        cfg.authentication.enable = false;
        cfg.authentication.gmeAuth.path = memoryAuthPath;
        cfg.socketIO.clientOptions.reconnection = false;
        if (typeof cacheSize === 'number') {
            cfg.storage.cache = cacheSize;
        }
        return new Client(cfg);
    }

    function connectAndOpen(cli, projId, branchName) {
        var d = Q.defer();
        cli.connectToDatabase(function (err) {
            if (err) {
                d.reject(err);
                return;
            }
            cli.selectProject(projId, branchName || 'master', function (err2) {
                if (err2) {
                    d.reject(err2);
                } else {
                    d.resolve();
                }
            });
        });
        return d.promise;
    }

    // A busy machine can need more than a fixed wait: waits on (at most 4 seconds) until the UIs have the
    // paths that are expected next. It never ends a wait early, and the test checks the paths after it.
    function settled(uis, expectedByUi, minimalWait) {
        var deadline = Date.now() + minimalWait + 4000;

        function isSettled() {
            return uis.every(function (ui, index) {
                return ui.getLoadedPaths().sort().join() === expectedByUi[index].slice().sort().join();
            });
        }

        function wait() {
            return isSettled() || Date.now() > deadline ? null : Q.delay(20).then(wait);
        }

        return Q.delay(minimalWait).then(wait);
    }

    function eventMap(events) {
        var map = {load: [], update: [], unload: [], complete: false, incomplete: false},
            i;

        for (i = 0; i < events.length; i += 1) {
            if (events[i].etype === 'complete') {
                map.complete = true;
            } else if (events[i].etype === 'incomplete') {
                map.incomplete = true;
            } else if (map[events[i].etype]) {
                map[events[i].etype].push(events[i].eid);
            }
        }
        return map;
    }

    // Helper attaching a replaceable listener to an existing UI wrapper.
    function createInteractiveUI(cli) {
        var pending = null,
            batches = [],
            trackedPaths = {},
            uiId = cli.addUI({}, function (events) {
                var i;
                for (i = 0; i < events.length; i += 1) {
                    if (events[i].etype === 'load') {
                        trackedPaths[events[i].eid] = true;
                    } else if (events[i].etype === 'unload') {
                        delete trackedPaths[events[i].eid];
                    }
                }
                batches.push(events);
                if (pending) {
                    var res = pending;
                    pending = null;
                    res.resolve(events);
                }
            });

        return {
            id: uiId,
            batches: batches,
            getLoadedPaths: function () {
                return Object.keys(trackedPaths);
            },
            updateTerritory: function (patterns) {
                var d = Q.defer();
                pending = d;
                cli.updateTerritory(uiId, patterns);
                return d.promise;
            },
            mutate: function (fn) {
                var eventD = Q.defer(),
                    syncD = Q.defer(),
                    handler = function (emitter, eventData) {
                        if (eventData && eventData.status === cli.CONSTANTS.BRANCH_STATUS.SYNC) {
                            cli.removeEventListener(cli.CONSTANTS.BRANCH_STATUS_CHANGED, handler);
                            syncD.resolve();
                        }
                    };

                pending = eventD;
                cli.addEventListener(cli.CONSTANTS.BRANCH_STATUS_CHANGED, handler);
                fn();
                return Q.all([eventD.promise, syncD.promise]).then(function (res) {
                    return res[0];
                });
            },
            nextEventBatch: function () {
                var d = Q.defer();
                pending = d;
                return d.promise;
            },
            remove: function () {
                cli.removeUI(uiId);
            }
        };
    }

    before(function (done) {
        var port = 24125,
            seedStorage;

        this.timeout(15000);
        if (!hadWindow) {
            global.window = {addEventListener: function () {}};
        }

        gmeConfig = testFixture.getGmeConfig();
        gmeConfig.server.port = port;
        gmeConfig.storage.database.type = 'memory';
        gmeConfig.authentication.enable = false;
        gmeConfig.authentication.gmeAuth.path = memoryAuthPath;
        gmeConfig.socketIO.clientOptions.reconnection = false;

        browserStorage = testFixture.requirejs('common/storage/browserstorage');
        nodeStorage = testFixture.requirejs('common/storage/nodestorage');
        originalGetStorage = browserStorage.getStorage;
        browserStorage.getStorage = function (logger, cfg) {
            return nodeStorage.createStorage(null, null, logger, cfg);
        };
        Client = testFixture.requirejs('client/client');

        function openSeedStorage() {
            var d = Q.defer(),
                settled = false;

            seedStorage = nodeStorage.createStorage(
                'http://127.0.0.1:' + port,
                null,
                testFixture.logger.fork('seedStorage'),
                gmeConfig
            );
            seedStorage.open(function (connectionState) {
                if (settled) {
                    return;
                }
                if (connectionState === testFixture.STORAGE_CONSTANTS.CONNECTED) {
                    settled = true;
                    d.resolve();
                } else {
                    settled = true;
                    d.reject(new Error('Seed storage connection failed: ' + connectionState));
                }
            });
            return d.promise;
        }

        server = WebGME.standaloneServer(gmeConfig);
        Q.ninvoke(server, 'start')
            .then(function () {
                return openSeedStorage();
            })
            .then(function () {
                return seedStorage.createProject(projectName, 'guest', 'project');
            })
            .then(function (createdProjectId) {
                projectId = createdProjectId;
                return seedStorage.openProject(projectId);
            })
            .spread(function (project) {
                // Build a realistic hierarchy:
                //   ROOT ('')
                //     /1 (FCO) -> in ROOT.MetaAspectSet
                //     /c1 (Container1)
                //       /v1 (View1) -> sets: exposed [m1, m2], extra [m3], _mixins [fco]
                //       /m1 (Member1) -> child /p1 (Port1) -> grandchild /gp1
                //       /m2 (Member2) -> child /p2 (Port2)
                //       /m3 (Member3) -> child /p3 (Port3)
                //       /m4 (Member4) -> child /p4 (Port4)
                //     /c2 (Container2)
                //       /v2 (View2) -> sets: exposed [m3, m4]
                var core = new Core(project, {
                        globConf: gmeConfig,
                        logger: testFixture.logger.fork('seedCore')
                    }),
                    root = core.createNode(),
                    fco = core.createNode({parent: root, relid: '1'}),
                    c1 = core.createNode({parent: root, base: fco}),
                    c2 = core.createNode({parent: root, base: fco}),
                    v1 = core.createNode({parent: c1, base: fco}),
                    v2 = core.createNode({parent: c2, base: fco}),
                    m1 = core.createNode({parent: c1, base: fco}),
                    m2 = core.createNode({parent: c1, base: fco}),
                    m3 = core.createNode({parent: c1, base: fco}),
                    m4 = core.createNode({parent: c1, base: fco}),
                    p1 = core.createNode({parent: m1, base: fco}),
                    p2 = core.createNode({parent: m2, base: fco}),
                    p3 = core.createNode({parent: m3, base: fco}),
                    p4 = core.createNode({parent: m4, base: fco}),
                    gp1 = core.createNode({parent: p1, base: fco}),
                    fcoPath = core.getPath(fco),
                    persisted;

                core.setAttribute(fco, 'name', 'FCO');
                core.setAttribute(c1, 'name', 'Container1');
                core.setAttribute(c2, 'name', 'Container2');
                core.setAttribute(v1, 'name', 'View1');
                core.setAttribute(v2, 'name', 'View2');
                core.setAttribute(m1, 'name', 'Member1');
                core.setAttribute(m2, 'name', 'Member2');
                core.setAttribute(m3, 'name', 'Member3');
                core.setAttribute(m4, 'name', 'Member4');
                core.setAttribute(p1, 'name', 'Port1');
                core.setAttribute(p2, 'name', 'Port2');
                core.setAttribute(p3, 'name', 'Port3');
                core.setAttribute(p4, 'name', 'Port4');
                core.setAttribute(gp1, 'name', 'GrandPort1');

                core.createSet(root, 'MetaAspectSet');
                core.addMember(root, 'MetaAspectSet', fco);

                core.createSet(v1, 'exposed');
                core.addMember(v1, 'exposed', m1);
                core.addMember(v1, 'exposed', m2);

                core.createSet(v1, 'extra');
                core.addMember(v1, 'extra', m3);

                core.createSet(v2, 'exposed');
                core.addMember(v2, 'exposed', m3);
                core.addMember(v2, 'exposed', m4);

                core.createSet(root, 'MetaAspectSetTest');
                core.addMember(root, 'MetaAspectSetTest', c1);
                core.addMixin(v1, fcoPath);

                nodes = {
                    c1: core.getPath(c1),
                    c2: core.getPath(c2),
                    v1: core.getPath(v1),
                    v2: core.getPath(v2),
                    m1: core.getPath(m1),
                    m2: core.getPath(m2),
                    m3: core.getPath(m3),
                    m4: core.getPath(m4),
                    p1: core.getPath(p1),
                    p2: core.getPath(p2),
                    p3: core.getPath(p3),
                    p4: core.getPath(p4),
                    gp1: core.getPath(gp1),
                    fcoId: fcoPath
                };

                persisted = core.persist(root);
                return project.makeCommit('master', [], persisted.rootHash, persisted.objects, 'build fixture');
            })
            .then(function () {
                return Q.ninvoke(seedStorage, 'close');
            })
            .then(function () {
                client = createClient(port);
                return connectAndOpen(client, projectId, 'master');
            })
            .then(function () {
                writerClient = createClient(port);
                return connectAndOpen(writerClient, projectId, 'master');
            })
            .then(function () {
                writerUi = createInteractiveUI(writerClient);
                return writerUi.updateTerritory({'': {children: 4}});
            })
            .nodeify(done);
    });

    afterEach(function () {
        if (client) {
            client._removeAllUIs();
        }
    });

    after(function (done) {
        var closeClient = client ? Q.ninvoke(client, 'disconnectFromDatabase').catch(function () {}) : Q(),
            closeWriter = writerClient ?
                Q.ninvoke(writerClient, 'disconnectFromDatabase').catch(function () {}) : Q();
        Q.all([closeClient, closeWriter])
            .then(function () {
                if (browserStorage && originalGetStorage) {
                    browserStorage.getStorage = originalGetStorage;
                }
                if (hadWindow) {
                    global.window = originalWindow;
                } else {
                    delete global.window;
                }
                if (server && server.isRunning()) {
                    return Q.ninvoke(server, 'stop');
                }
            })
            .nodeify(done);
    });

    it('should load named set members with depth 0 without loading their children', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, sets: {exposed: 0}};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.v1, nodes.m1, nodes.m2]);
                expect(map.load).to.not.include(nodes.p1);
                expect(map.load).to.not.include(nodes.p2);
                expect(map.load).to.not.include(nodes.m3);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should load named set members and their direct children when depth is 1', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, sets: {exposed: 1}};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.v1, nodes.m1, nodes.m2, nodes.p1, nodes.p2]);
                expect(map.load).to.not.include(nodes.gp1);
                expect(map.load).to.not.include(nodes.m3);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should support shorthand sets: <number> across all user sets (excluding _mixins)', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, sets: 1};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([
                    nodes.v1,
                    nodes.m1,
                    nodes.m2,
                    nodes.m3,
                    nodes.p1,
                    nodes.p2,
                    nodes.p3
                ]);
                // _mixins target (/1) must not be pulled in by sets: 1
                expect(map.load).to.not.include(nodes.fcoId);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should emit update on nested owner and load/unload on addMember/removeMember', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, sets: {exposed: 1}};

        ui.updateTerritory(patterns)
            .then(function () {
                var batch = ui.nextEventBatch();
                return writerUi.mutate(function () {
                    writerClient.addMember(nodes.v1, nodes.m4, 'exposed', 'add m4 to exposed');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);
                expect(map.load).to.have.members([nodes.m4, nodes.p4]);

                var batch = ui.nextEventBatch();
                return writerUi.mutate(function () {
                    writerClient.removeMember(nodes.v1, nodes.m4, 'exposed', 'remove m4 from exposed');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);
                expect(map.unload).to.have.members([nodes.m4, nodes.p4]);
            })
            .nodeify(done);
    });

    it('should emit update on ROOT owner and unload on ROOT removeMember', function (done) {
        var ui = createInteractiveUI(client);

        ui.updateTerritory({'': {children: 0, sets: {MetaAspectSetTest: 0}}})
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();
                expect(map.load).to.have.members(['', nodes.c1]);

                return writerUi.mutate(function () {
                    writerClient.addMember('', nodes.c2, 'MetaAspectSetTest', 'add c2 to root set');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();
                expect(map.update).to.include('');
                expect(map.load).to.eql([nodes.c2]);

                return writerUi.mutate(function () {
                    writerClient.removeMember('', nodes.c2, 'MetaAspectSetTest', 'remove c2 from root set');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include('');
                expect(map.unload).to.eql([nodes.c2]);
            })
            .nodeify(done);
    });

    it('should emit update on nested owner for member registry and attribute edits/deletions', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, sets: {exposed: 0}};

        ui.updateTerritory(patterns)
            .then(function () {
                return ui.mutate(function () {
                    client.setMemberRegistry(nodes.v1, nodes.m1, 'exposed', 'position', {x: 10, y: 20});
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);

                return ui.mutate(function () {
                    client.delMemberRegistry(nodes.v1, nodes.m1, 'exposed', 'position');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);

                return ui.mutate(function () {
                    client.setMemberAttribute(nodes.v1, nodes.m1, 'exposed', 'role', 'primary');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);

                return ui.mutate(function () {
                    client.delMemberAttribute(nodes.v1, nodes.m1, 'exposed', 'role');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should emit update/load/unload on member and member child mutations and on deleteSet', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {},
            tempChildId;

        patterns[nodes.v1] = {children: 0, sets: 1};

        ui.updateTerritory(patterns)
            .then(function () {
                return ui.mutate(function () {
                    client.setAttribute(nodes.m1, 'name', 'Member1Renamed');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.m1);

                return ui.mutate(function () {
                    tempChildId = client.createNode({parentId: nodes.m1, baseId: nodes.fcoId});
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.load).to.include(tempChildId);

                return ui.mutate(function () {
                    client.deleteNode(tempChildId);
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.unload).to.include(tempChildId);

                return ui.mutate(function () {
                    client.deleteSet(nodes.v1, 'extra');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.update).to.include(nodes.v1);
                expect(map.unload).to.have.members([nodes.m3, nodes.p3]);

                // Restore extra set for downstream tests
                var batch = ui.nextEventBatch();
                return writerUi.mutate(function () {
                    writerClient.startTransaction('restore extra');
                    writerClient.createSet(nodes.v1, 'extra');
                    writerClient.addMember(nodes.v1, nodes.m3, 'extra');
                    writerClient.completeTransaction('restore extra');
                }).then(function () {
                    return batch;
                });
            })
            .then(function () {
                ui.remove();
            })
            .nodeify(done);
    });

    it('should handle deleting a set member node cleanly without dangling loadError stalls', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {},
            ephemeralMember;

        patterns[nodes.v1] = {children: 0, sets: {exposed: 0}};

        ui.updateTerritory(patterns)
            .then(function () {
                return ui.mutate(function () {
                    client.startTransaction('create ephemeral member');
                    ephemeralMember = client.createNode({parentId: nodes.v1, baseId: nodes.fcoId});
                    client.addMember(nodes.v1, ephemeralMember, 'exposed');
                    client.completeTransaction('create ephemeral member');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.load).to.include(ephemeralMember);

                // Delete the member node itself while it is still referenced by v1.exposed.
                return ui.mutate(function () {
                    client.deleteNode(ephemeralMember);
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.incomplete).to.equal(false);
                expect(map.unload).to.include(ephemeralMember);

                // Subsequent events must continue firing normally (no loadError lockup).
                return ui.mutate(function () {
                    client.setAttribute(nodes.m2, 'name', 'Member2Check');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.update).to.include(nodes.m2);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should terminate cleanly on self-membership and support territory switching/clearing', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v2] = {children: 0, sets: 0};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.load).to.have.members([nodes.v2, nodes.m3, nodes.m4]);

                // Make v2 a member of its own set.
                return ui.mutate(function () {
                    client.addMember(nodes.v2, nodes.v2, 'exposed');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.update).to.include(nodes.v2);

                // Switch territory to v1.exposed: 0.
                var nextPatterns = {};
                nextPatterns[nodes.v1] = {children: 0, sets: {exposed: 0}};
                return ui.updateTerritory(nextPatterns);
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.unload).to.have.members([nodes.v2, nodes.m3, nodes.m4]);
                expect(map.load).to.have.members([nodes.v1, nodes.m1, nodes.m2]);

                // Clear territory completely.
                return ui.updateTerritory({});
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.unload).to.have.members([nodes.v1, nodes.m1, nodes.m2]);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should merge cumulative patterns across concurrent UIs', function (done) {
        var freshClient = createClient(gmeConfig.server.port),
            ui1,
            ui2,
            ui1Initial,
            ui2Initial,
            p1 = {},
            p2 = {};

        p1[nodes.v1] = {children: 0, sets: 0};
        p2[nodes.v1] = {children: 0, sets: {exposed: 1}};

        connectAndOpen(freshClient, projectId, 'master')
            .then(function () {
                ui1 = createInteractiveUI(freshClient);
                ui2 = createInteractiveUI(freshClient);
                return Q.all([
                    ui1.updateTerritory(p1),
                    ui2.updateTerritory(p2)
                ]);
            })
            .then(function (results) {
                ui1Initial = eventMap(results[0]);
                ui2Initial = eventMap(results[1]);

                expect(ui1Initial.load).to.have.members([nodes.v1, nodes.m1, nodes.m2, nodes.m3]);
                expect(ui1Initial.load).to.not.include(nodes.p1);
                expect(ui2Initial.load).to.have.members([nodes.v1, nodes.m1, nodes.m2, nodes.p1, nodes.p2]);

                // Trigger a commit from writerClient and immediately call updateTerritory while loading may occur.
                var ui1Commit = ui1.nextEventBatch(),
                    p3 = {};
                p3[nodes.v2] = {children: 0, sets: {exposed: 1}};

                writerClient.setAttribute(nodes.m1, 'name', 'Member1Concurrent');
                return Q.all([ui1Commit, ui2.updateTerritory(p3)]);
            })
            .then(function (results) {
                expect(eventMap(results[0]).update).to.include(nodes.m1);
                expect(eventMap(results[1]).load).to.include(nodes.p3);
                expect(eventMap(results[1]).load).to.include(nodes.p4);
                ui1.remove();
                ui2.remove();
                return Q.ninvoke(freshClient, 'disconnectFromDatabase');
            })
            .nodeify(done);
    });

    it('should batch roots, set members, and children into 3 loadPaths waves from a cold cache', function (done) {
        var coldClient = createClient(gmeConfig.server.port),
            loadCalls = [],
            projectObj,
            origLoadPaths,
            ui,
            patterns = {};

        patterns[nodes.v1] = {children: 0, sets: {exposed: 1}};
        patterns[nodes.v2] = {children: 0, sets: {exposed: 1}};

        connectAndOpen(coldClient, projectId, 'master')
            .then(function () {
                projectObj = coldClient.getProjectObject();
                origLoadPaths = projectObj.loadPaths.bind(projectObj);
                projectObj.loadPaths = function (rootKey, paths, cb) {
                    loadCalls.push(paths.slice());
                    return origLoadPaths(rootKey, paths, cb);
                };

                ui = createInteractiveUI(coldClient);
                return ui.updateTerritory(patterns);
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([
                    nodes.v1,
                    nodes.v2,
                    nodes.m1,
                    nodes.m2,
                    nodes.m3,
                    nodes.m4,
                    nodes.p1,
                    nodes.p2,
                    nodes.p3,
                    nodes.p4
                ]);

                // Wave 1: [v1, v2], Wave 2: [m1, m2, m3, m4], Wave 3: [p1, p2, p3, p4]
                expect(loadCalls.length).to.equal(3);
                expect(loadCalls[0]).to.have.members([nodes.v1, nodes.v2]);
                expect(loadCalls[1]).to.have.members([nodes.m1, nodes.m2, nodes.m3, nodes.m4]);
                expect(loadCalls[2]).to.have.members([nodes.p1, nodes.p2, nodes.p3, nodes.p4]);

                projectObj.loadPaths = origLoadPaths;
                ui.remove();
                return Q.ninvoke(coldClient, 'disconnectFromDatabase');
            })
            .nodeify(done);
    });

    it('should increment SET_MODIFIED_REGISTRY in SetCore on delMember, delMemberAttribute, and delMemberRegistry',
        function (done) {
            Q.ninvoke(client, 'getCoreInstance', {})
                .then(function (res) {
                    var core = res.core,
                        root = res.rootNode,
                        owner = core.createNode({parent: root}),
                        member = core.createNode({parent: root}),
                        mPath = core.getPath(member),
                        c0,
                        c1,
                        c2,
                        c3;

                    core.createSet(owner, 's');
                    core.addMember(owner, 's', member);
                    core.setMemberAttribute(owner, 's', mPath, 'a', 1);
                    core.setMemberRegistry(owner, 's', mPath, 'r', 2);
                    c0 = core.getRegistry(owner, CORE_CONSTANTS.SET_MODIFIED_REGISTRY);

                    core.delMemberAttribute(owner, 's', mPath, 'a');
                    c1 = core.getRegistry(owner, CORE_CONSTANTS.SET_MODIFIED_REGISTRY);
                    expect(c1).to.be.greaterThan(c0);

                    core.delMemberRegistry(owner, 's', mPath, 'r');
                    c2 = core.getRegistry(owner, CORE_CONSTANTS.SET_MODIFIED_REGISTRY);
                    expect(c2).to.be.greaterThan(c1);

                    core.delMember(owner, 's', mPath);
                    c3 = core.getRegistry(owner, CORE_CONSTANTS.SET_MODIFIED_REGISTRY);
                    expect(c3).to.be.greaterThan(c2);
                })
                .nodeify(done);
        }
    );

    it('should keep latest updateTerritory when superseded mid-flight (A -> B and A -> {})', function (done) {
        var raceClient = createClient(gmeConfig.server.port),
            ui,
            projectObj,
            origLoadPaths,
            delayNext = false,
            patternA = {},
            patternB = {};

        patternA[nodes.v1] = {children: 0, sets: {exposed: 1}};
        patternB[nodes.v2] = {children: 0, sets: {exposed: 0}};

        this.timeout(10000);

        connectAndOpen(raceClient, projectId, 'master')
            .then(function () {
                projectObj = raceClient.getProjectObject();
                origLoadPaths = projectObj.loadPaths.bind(projectObj);
                projectObj.loadPaths = function (rootKey, paths, cb) {
                    if (delayNext) {
                        delayNext = false;
                        setTimeout(function () {
                            origLoadPaths(rootKey, paths, cb);
                        }, 60);
                        return;
                    }
                    origLoadPaths(rootKey, paths, cb);
                };

                ui = createInteractiveUI(raceClient);
                delayNext = true;
                raceClient.updateTerritory(ui.id, patternA);

                return Q.delay(15).then(function () {
                    raceClient.updateTerritory(ui.id, patternB);
                    return settled([ui], [[nodes.v2, nodes.m3, nodes.m4]], 150);
                });
            })
            .then(function () {
                expect(ui.getLoadedPaths()).to.have.members([nodes.v2, nodes.m3, nodes.m4]);

                // Now start another slow patternA load and immediately clear with {}.
                delayNext = true;
                raceClient.updateTerritory(ui.id, patternA);

                return Q.delay(15).then(function () {
                    raceClient.updateTerritory(ui.id, {});
                    return settled([ui], [[]], 150);
                });
            })
            .then(function () {
                expect(ui.getLoadedPaths()).to.eql([]);
                projectObj.loadPaths = origLoadPaths;
                ui.remove();
                return Q.ninvoke(raceClient, 'disconnectFromDatabase');
            })
            .nodeify(done);
    });

    it('should serialize updateTerritory and outside commits so waves never overlap', function (done) {
        var serialClient = createClient(gmeConfig.server.port),
            ui,
            projectObj,
            origLoadPaths,
            inFlight = 0,
            maxInFlight = 0,
            pV1 = {},
            pV2 = {},
            batchPromise;

        pV1[nodes.v1] = {children: 0, sets: {exposed: 1}};
        pV2[nodes.v2] = {children: 0, sets: {exposed: 1}};

        this.timeout(10000);

        connectAndOpen(serialClient, projectId, 'master')
            .then(function () {
                projectObj = serialClient.getProjectObject();
                origLoadPaths = projectObj.loadPaths.bind(projectObj);
                projectObj.loadPaths = function (rootKey, paths, cb) {
                    inFlight += 1;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    setTimeout(function () {
                        origLoadPaths(rootKey, paths, function (err) {
                            inFlight -= 1;
                            cb(err);
                        });
                    }, 15);
                };

                ui = createInteractiveUI(serialClient);
                serialClient.updateTerritory(ui.id, pV2);
                batchPromise = ui.updateTerritory(pV1);

                // Trigger concurrent outside commits while territory switches are queued/running.
                return Q.all([
                    batchPromise,
                    writerUi.mutate(function () {
                        writerClient.addMember(nodes.v1, nodes.m4, 'exposed');
                    }).then(function () {
                        return writerUi.mutate(function () {
                            writerClient.setAttribute(nodes.m1, 'name', 'Member1Serialized');
                        });
                    }).then(function () {
                        return writerUi.mutate(function () {
                            writerClient.removeMember(nodes.v1, nodes.m4, 'exposed');
                        });
                    })
                ]);
            })
            .then(function () {
                return settled([ui], [[nodes.v1, nodes.m1, nodes.m2, nodes.p1, nodes.p2]], 200);
            })
            .then(function () {
                var i,
                    map;

                expect(maxInFlight).to.equal(1);
                for (i = 0; i < ui.batches.length; i += 1) {
                    map = eventMap(ui.batches[i]);
                    expect(map.complete).to.equal(true);
                    expect(map.incomplete).to.equal(false);
                }
                expect(ui.getLoadedPaths()).to.have.members([nodes.v1, nodes.m1, nodes.m2, nodes.p1, nodes.p2]);
                projectObj.loadPaths = origLoadPaths;
                ui.remove();
                return Q.ninvoke(serialClient, 'disconnectFromDatabase');
            })
            .nodeify(done);
    });

    it('should chunk large set+children waves under tight storage.cache while batching at default cache',
        function (done) {
            var scaleProjName = 'territorySetsScaleProject',
                scaleProjId,
                scalePattern = {},
                seedStorage,
                tightClient,
                defaultClient,
                tightCalls = [],
                defaultCalls = [],
                tightUi,
                defaultUi,
                v1Path,
                v2Path;

            this.timeout(15000);

            function openSeed() {
                var d = Q.defer(),
                    settled = false;

                seedStorage = nodeStorage.createStorage(
                    'http://127.0.0.1:' + gmeConfig.server.port,
                    null,
                    testFixture.logger.fork('scaleSeed'),
                    gmeConfig
                );
                seedStorage.open(function (connState) {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    if (connState === testFixture.STORAGE_CONSTANTS.CONNECTED) {
                        d.resolve();
                    } else {
                        d.reject(new Error('Scale seed storage failed: ' + connState));
                    }
                });
                return d.promise;
            }

            openSeed()
                .then(function () {
                    return seedStorage.createProject(scaleProjName, 'guest', 'project');
                })
                .then(function (createdId) {
                    scaleProjId = createdId;
                    return seedStorage.openProject(scaleProjId);
                })
                .spread(function (project) {
                    var core = new Core(project, {
                            globConf: gmeConfig,
                            logger: testFixture.logger.fork('scaleCore')
                        }),
                        root = core.createNode(),
                        fco = core.createNode({parent: root, relid: '1'}),
                        v1 = core.createNode({parent: root, base: fco}),
                        v2 = core.createNode({parent: root, base: fco}),
                        i,
                        owner,
                        member,
                        persisted;

                    core.setAttribute(fco, 'name', 'FCO');
                    core.createSet(root, 'MetaAspectSet');
                    core.addMember(root, 'MetaAspectSet', fco);
                    core.createSet(v1, 'exposed');
                    core.createSet(v2, 'exposed');

                    // 120 members (60 per view) * (1 member + 2 children) + 2 views = 362 territory nodes
                    for (i = 0; i < 120; i += 1) {
                        owner = i < 60 ? v1 : v2;
                        member = core.createNode({parent: root, base: fco});
                        core.setAttribute(member, 'name', 'ScaleMember_' + i);
                        core.createNode({parent: member, base: fco});
                        core.createNode({parent: member, base: fco});
                        core.addMember(owner, 'exposed', member);
                    }

                    v1Path = core.getPath(v1);
                    v2Path = core.getPath(v2);
                    scalePattern[v1Path] = {children: 0, sets: {exposed: 1}};
                    scalePattern[v2Path] = {children: 0, sets: {exposed: 1}};

                    persisted = core.persist(root);
                    return project.makeCommit('master', [], persisted.rootHash, persisted.objects, 'scale fixture');
                })
                .then(function () {
                    return Q.ninvoke(seedStorage, 'close');
                })
                .then(function () {
                    // cache = 80 -> chunkSize = 20
                    tightClient = createClient(gmeConfig.server.port, 80);
                    return connectAndOpen(tightClient, scaleProjId, 'master');
                })
                .then(function () {
                    var projectObj = tightClient.getProjectObject(),
                        origLoad = projectObj.loadPaths.bind(projectObj);

                    projectObj.loadPaths = function (rootKey, paths, cb) {
                        tightCalls.push(paths.slice());
                        return origLoad(rootKey, paths, cb);
                    };

                    tightUi = createInteractiveUI(tightClient);
                    return tightUi.updateTerritory(scalePattern);
                })
                .then(function (events) {
                    var map = eventMap(events),
                        i;

                    expect(map.complete).to.equal(true);
                    expect(map.incomplete).to.equal(false);
                    expect(map.load.length).to.equal(362);
                    expect(tightCalls.length).to.be.greaterThan(3);
                    for (i = 0; i < tightCalls.length; i += 1) {
                        expect(tightCalls[i].length).to.be.at.most(20);
                    }

                    tightUi.remove();
                    return Q.ninvoke(tightClient, 'disconnectFromDatabase');
                })
                .then(function () {
                    // default cache = 2000 -> chunkSize = 250 -> 3 unchunked waves (2, 120, 240)
                    defaultClient = createClient(gmeConfig.server.port);
                    return connectAndOpen(defaultClient, scaleProjId, 'master');
                })
                .then(function () {
                    var projectObj = defaultClient.getProjectObject(),
                        origLoad = projectObj.loadPaths.bind(projectObj);

                    projectObj.loadPaths = function (rootKey, paths, cb) {
                        defaultCalls.push(paths.slice());
                        return origLoad(rootKey, paths, cb);
                    };

                    defaultUi = createInteractiveUI(defaultClient);
                    return defaultUi.updateTerritory(scalePattern);
                })
                .then(function (events) {
                    var map = eventMap(events);

                    expect(map.complete).to.equal(true);
                    expect(map.incomplete).to.equal(false);
                    expect(map.load.length).to.equal(362);
                    expect(defaultCalls.length).to.equal(3);
                    expect(defaultCalls[0].length).to.equal(2);
                    expect(defaultCalls[1].length).to.equal(120);
                    expect(defaultCalls[2].length).to.equal(240);

                    defaultUi.remove();
                    return Q.ninvoke(defaultClient, 'disconnectFromDatabase');
                })
                .nodeify(done);
        }
    );

    it('should handle a burst across 10 concurrent UIs interleaved with live commits', function (done) {
        var burstClient = createClient(gmeConfig.server.port),
            uis = [],
            expectedByUi = [],
            pV1All = {},
            pV2Exposed = {},
            pRootSet = {'': {children: 0, sets: {MetaAspectSetTest: 0}}},
            pEmpty = {},
            patternsList;

        pV1All[nodes.v1] = {children: 0, sets: 1};
        pV2Exposed[nodes.v2] = {children: 0, sets: {exposed: 1}};
        patternsList = [
            {
                pattern: pV1All,
                expected: [nodes.v1, nodes.m1, nodes.m2, nodes.m3, nodes.p1, nodes.p2, nodes.p3]
            },
            {
                pattern: pV2Exposed,
                expected: [nodes.v2, nodes.m3, nodes.m4, nodes.p3, nodes.p4]
            },
            {
                pattern: pRootSet,
                expected: ['', nodes.c1]
            },
            {
                pattern: pEmpty,
                expected: []
            }
        ];

        this.timeout(10000);

        connectAndOpen(burstClient, projectId, 'master')
            .then(function () {
                var i,
                    ui,
                    target;

                for (i = 0; i < 10; i += 1) {
                    ui = createInteractiveUI(burstClient);
                    uis.push(ui);
                    // Rapidly churn each UI through an initial pattern, an empty clear, and its final target.
                    burstClient.updateTerritory(ui.id, patternsList[(i + 1) % 3].pattern);
                    burstClient.updateTerritory(ui.id, {});
                    target = patternsList[i % patternsList.length];
                    expectedByUi.push(target.expected);
                    burstClient.updateTerritory(ui.id, target.pattern);
                }

                // Interleave live commits while the burst is draining.
                return writerUi.mutate(function () {
                    writerClient.setAttribute(nodes.m1, 'name', 'BurstRename1');
                }).then(function () {
                    return writerUi.mutate(function () {
                        writerClient.addMember(nodes.v1, nodes.m4, 'exposed');
                    });
                }).then(function () {
                    return writerUi.mutate(function () {
                        writerClient.removeMember(nodes.v1, nodes.m4, 'exposed');
                    });
                });
            })
            .then(function () {
                return settled(uis, expectedByUi, 250);
            })
            .then(function () {
                var i,
                    j,
                    map;

                for (i = 0; i < uis.length; i += 1) {
                    for (j = 0; j < uis[i].batches.length; j += 1) {
                        map = eventMap(uis[i].batches[j]);
                        expect(map.complete).to.equal(true);
                        expect(map.incomplete).to.equal(false);
                    }
                    expect(uis[i].getLoadedPaths()).to.have.members(expectedByUi[i]);
                    uis[i].remove();
                }

                return Q.ninvoke(burstClient, 'disconnectFromDatabase');
            })
            .nodeify(done);
    });
});
