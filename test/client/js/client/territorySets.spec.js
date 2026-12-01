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

    function createClient(port) {
        var cfg = testFixture.getGmeConfig();
        cfg.server.port = port;
        cfg.storage.database.type = 'memory';
        cfg.authentication.enable = false;
        cfg.authentication.gmeAuth.path = memoryAuthPath;
        cfg.socketIO.clientOptions.reconnection = false;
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
            uiId = cli.addUI({}, function (events) {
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
        var port = 42125,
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
});
