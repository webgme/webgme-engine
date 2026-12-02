/*eslint-env node, mocha*/
/**
 * Integration tests for pointer-following territory patterns (`pointers: <number>` and
 * `pointers: { [pointerName]: <number> }`), cumulative wave-batched `loadPaths` loading,
 * inheritance propagation, null/ROOT targets, and live pointer mutations.
 */
var path = require('path'),
    Q = require('q'),
    testFixture = require('../../../_globals.js');

describe('client territory pointer patterns', function () {
    'use strict';

    var WebGME = testFixture.WebGME,
        expect = testFixture.expect,
        memoryAuthPath = path.join(__dirname, '../../../../src/server/middleware/auth/memorygmeauth'),
        Core = testFixture.requirejs('common/core/core'),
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
        projectName = 'territoryPointersProject',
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
        var port = 42126,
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
                //   ROOT ('') -> pointer: rootPtr -> c1
                //     /1 (FCO) -> in ROOT.MetaAspectSet
                //     /c1 (Container1)
                //       /v1 (View1) -> pointers: ptrA -> m1, ptrB -> m2, nullPtr -> null; set: setA [m3]
                //       /m1 (Member1) -> child /p1 (Port1) -> grandchild /gp1
                //       /m2 (Member2) -> child /p2 (Port2)
                //       /m3 (Member3) -> child /p3 (Port3)
                //       /m4 (Member4) -> child /p4 (Port4)
                //     /c2 (Container2)
                //       /v2 (View2) -> pointer: ptrA -> m3, toRoot -> ''
                //       /proto (Proto) -> child /protoChild, pointer: inheritedPtr -> m1
                //       /inst (Inst, base: proto)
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
                    proto = core.createNode({parent: c2, base: fco}),
                    protoChild = core.createNode({parent: proto, base: fco}),
                    inst = core.createNode({parent: c2, base: proto}),
                    m1 = core.createNode({parent: c1, base: fco}),
                    m2 = core.createNode({parent: c1, base: fco}),
                    m3 = core.createNode({parent: c1, base: fco}),
                    m4 = core.createNode({parent: c1, base: fco}),
                    p1 = core.createNode({parent: m1, base: fco}),
                    p2 = core.createNode({parent: m2, base: fco}),
                    p3 = core.createNode({parent: m3, base: fco}),
                    p4 = core.createNode({parent: m4, base: fco}),
                    gp1 = core.createNode({parent: p1, base: fco}),
                    persisted;

                core.setAttribute(fco, 'name', 'FCO');
                core.setAttribute(c1, 'name', 'Container1');
                core.setAttribute(c2, 'name', 'Container2');
                core.setAttribute(v1, 'name', 'View1');
                core.setAttribute(v2, 'name', 'View2');
                core.setAttribute(proto, 'name', 'Proto');
                core.setAttribute(protoChild, 'name', 'ProtoChild');
                core.setAttribute(inst, 'name', 'Inst');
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

                core.setPointer(root, 'rootPtr', c1);

                core.setPointer(v1, 'ptrA', m1);
                core.setPointer(v1, 'ptrB', m2);
                core.setPointer(v1, 'nullPtr', null);
                core.createSet(v1, 'setA');
                core.addMember(v1, 'setA', m3);

                core.setPointer(v2, 'ptrA', m3);
                core.setPointer(v2, 'toRoot', root);

                core.setPointer(proto, 'inheritedPtr', m1);

                nodes = {
                    c1: core.getPath(c1),
                    c2: core.getPath(c2),
                    v1: core.getPath(v1),
                    v2: core.getPath(v2),
                    proto: core.getPath(proto),
                    protoChild: core.getPath(protoChild),
                    inst: core.getPath(inst),
                    m1: core.getPath(m1),
                    m2: core.getPath(m2),
                    m3: core.getPath(m3),
                    m4: core.getPath(m4),
                    p1: core.getPath(p1),
                    p2: core.getPath(p2),
                    p3: core.getPath(p3),
                    p4: core.getPath(p4),
                    gp1: core.getPath(gp1),
                    fcoId: core.getPath(fco)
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

    it('should load named pointer target with depth 0 without loading its children', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, pointers: {ptrA: 0}};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.v1, nodes.m1]);
                expect(map.load).to.not.include(nodes.p1);
                expect(map.load).to.not.include(nodes.m2);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should load named pointer target and its direct children when depth is 1', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, pointers: {ptrA: 1}};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.v1, nodes.m1, nodes.p1]);
                expect(map.load).to.not.include(nodes.gp1);
                expect(map.load).to.not.include(nodes.m2);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should support shorthand pointers: <number> across user pointers (skipping null and base)', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v1] = {children: 0, pointers: 1};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([
                    nodes.v1,
                    nodes.m1,
                    nodes.m2,
                    nodes.p1,
                    nodes.p2
                ]);
                // Internal 'base' pointer (/1) must not be pulled in by pointers: 1
                expect(map.load).to.not.include(nodes.fcoId);
                expect(map.load).to.not.include(nodes.m3);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should allow explicitly following the base pointer via named pointers: {base: depth}', function (done) {
        var ui = createInteractiveUI(client),
            patterns0 = {},
            patterns1 = {};

        patterns0[nodes.inst] = {children: 0, pointers: {base: 0}};
        patterns1[nodes.inst] = {children: 0, pointers: {base: 1}};

        ui.updateTerritory(patterns0)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.inst, nodes.proto]);
                expect(map.load).to.not.include(nodes.protoChild);

                return ui.updateTerritory(patterns1);
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.eql([nodes.protoChild]);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should emit update on nested owner and load/unload on setPointer, null, renamePointer, and delPointer',
        function (done) {
            var ui = createInteractiveUI(client),
                patterns = {};

            patterns[nodes.v1] = {children: 0, pointers: {ptrA: 1, ptrC: 1}};

            ui.updateTerritory(patterns)
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.load).to.have.members([nodes.v1, nodes.m1, nodes.p1]);
                    return writerUi.mutate(function () {
                        writerClient.setPointer(nodes.v1, 'ptrC', nodes.m4, 'add ptrC -> m4');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.update).to.include(nodes.v1);
                    expect(map.load).to.have.members([nodes.m4, nodes.p4]);

                    return writerUi.mutate(function () {
                        writerClient.setPointer(nodes.v1, 'ptrC', nodes.m3, 'retarget ptrC -> m3');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.update).to.include(nodes.v1);
                    expect(map.unload).to.have.members([nodes.m4, nodes.p4]);
                    expect(map.load).to.have.members([nodes.m3, nodes.p3]);

                    return writerUi.mutate(function () {
                        writerClient.setPointer(nodes.v1, 'ptrC', null, 'nullify ptrC');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.update).to.include(nodes.v1);
                    expect(map.unload).to.have.members([nodes.m3, nodes.p3]);

                    return writerUi.mutate(function () {
                        writerClient.setPointer(nodes.v1, 'ptrC', nodes.m4, 'restore ptrC -> m4');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.load).to.have.members([nodes.m4, nodes.p4]);

                    return writerUi.mutate(function () {
                        writerClient.renamePointer(nodes.v1, 'ptrC', 'ptrRenamed', 'rename ptrC');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.update).to.include(nodes.v1);
                    expect(map.unload).to.have.members([nodes.m4, nodes.p4]);

                    return writerUi.mutate(function () {
                        writerClient.renamePointer(nodes.v1, 'ptrRenamed', 'ptrC', 'rename back to ptrC');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events),
                        batch = ui.nextEventBatch();

                    expect(map.update).to.include(nodes.v1);
                    expect(map.load).to.have.members([nodes.m4, nodes.p4]);

                    return writerUi.mutate(function () {
                        writerClient.delPointer(nodes.v1, 'ptrC', 'delete ptrC');
                    }).then(function () {
                        return batch;
                    });
                })
                .then(function (events) {
                    var map = eventMap(events);
                    expect(map.update).to.include(nodes.v1);
                    expect(map.unload).to.have.members([nodes.m4, nodes.p4]);
                    ui.remove();
                })
                .nodeify(done);
        }
    );

    it('should support ROOT owner pointer mutations and pointers targeting ROOT', function (done) {
        var ui = createInteractiveUI(client),
            toRoot0 = {},
            toRoot1 = {};

        toRoot0[nodes.v2] = {children: 0, pointers: {toRoot: 0}};
        toRoot1[nodes.v2] = {children: 0, pointers: {toRoot: 1}};

        ui.updateTerritory({'': {children: 0, pointers: {rootPtr: 0}}})
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();
                expect(map.load).to.have.members(['', nodes.c1]);

                return writerUi.mutate(function () {
                    writerClient.setPointer('', 'rootPtr', nodes.c2, 'retarget rootPtr -> c2');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();
                expect(map.update).to.include('');
                expect(map.unload).to.eql([nodes.c1]);
                expect(map.load).to.eql([nodes.c2]);

                return writerUi.mutate(function () {
                    writerClient.delPointer('', 'rootPtr', 'delete rootPtr');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();
                expect(map.update).to.include('');
                expect(map.unload).to.eql([nodes.c2]);

                return writerUi.mutate(function () {
                    writerClient.setPointer('', 'rootPtr', nodes.c1, 'restore rootPtr -> c1');
                }).then(function () {
                    return batch;
                });
            })
            .then(function () {
                return ui.updateTerritory(toRoot0);
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.eql([nodes.v2]);
                expect(ui.getLoadedPaths()).to.have.members([nodes.v2, '']);
                expect(ui.getLoadedPaths()).to.not.include(nodes.c2);

                return ui.updateTerritory(toRoot1);
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.fcoId, nodes.c1, nodes.c2]);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should emit update/load/unload on target and target-child mutations', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {},
            tempChildId;

        patterns[nodes.v1] = {children: 0, pointers: 1};

        ui.updateTerritory(patterns)
            .then(function () {
                return ui.mutate(function () {
                    client.setAttribute(nodes.m1, 'name', 'Member1PointerRenamed');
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
                ui.remove();
            })
            .nodeify(done);
    });

    it('should follow inherited pointers and update when prototype or override changes', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.inst] = {children: 0, pointers: {inheritedPtr: 1}};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();

                expect(map.complete).to.equal(true);
                expect(map.load).to.have.members([nodes.inst, nodes.m1, nodes.p1]);

                return writerUi.mutate(function () {
                    writerClient.setPointer(nodes.proto, 'inheritedPtr', nodes.m2, 'proto inheritedPtr -> m2');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();

                expect(map.update).to.include(nodes.inst);
                expect(map.unload).to.have.members([nodes.m1, nodes.p1]);
                expect(map.load).to.have.members([nodes.m2, nodes.p2]);

                return writerUi.mutate(function () {
                    writerClient.setPointer(nodes.inst, 'inheritedPtr', nodes.m3, 'override inst inheritedPtr -> m3');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();

                expect(map.update).to.include(nodes.inst);
                expect(map.unload).to.have.members([nodes.m2, nodes.p2]);
                expect(map.load).to.have.members([nodes.m3, nodes.p3]);

                return writerUi.mutate(function () {
                    writerClient.delPointer(nodes.inst, 'inheritedPtr', 'delete inst override');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();

                expect(map.update).to.include(nodes.inst);
                expect(map.unload).to.have.members([nodes.m3, nodes.p3]);
                expect(map.load).to.have.members([nodes.m2, nodes.p2]);

                return writerUi.mutate(function () {
                    writerClient.setPointer(nodes.proto, 'inheritedPtr', nodes.m1, 'restore proto inheritedPtr');
                }).then(function () {
                    return batch;
                });
            })
            .then(function () {
                ui.remove();
            })
            .nodeify(done);
    });

    it('should handle undefined/null pointers and deleted target nodes without loadError stalls', function (done) {
        var ui = createInteractiveUI(client),
            nullCheckPatterns = {},
            tempPatterns = {},
            ephemeralTarget;

        nullCheckPatterns[nodes.v1] = {children: 0, pointers: {nonexistent: 1, nullPtr: 1}};
        tempPatterns[nodes.v1] = {children: 0, pointers: {ptrB: 0, tempPtr: 0}};

        ui.updateTerritory(nullCheckPatterns)
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.incomplete).to.equal(false);
                expect(map.load).to.eql([nodes.v1]);

                return ui.updateTerritory(tempPatterns);
            })
            .then(function () {
                return ui.mutate(function () {
                    client.startTransaction('create ephemeral pointer target');
                    ephemeralTarget = client.createNode({parentId: nodes.v1, baseId: nodes.fcoId});
                    client.setPointer(nodes.v1, 'tempPtr', ephemeralTarget);
                    client.completeTransaction('create ephemeral pointer target');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.load).to.include(ephemeralTarget);

                // Delete the pointed-to target node directly.
                return ui.mutate(function () {
                    client.deleteNode(ephemeralTarget);
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.incomplete).to.equal(false);
                expect(map.unload).to.include(ephemeralTarget);

                // Subsequent events must continue firing normally (no loadError lockup).
                return ui.mutate(function () {
                    client.setAttribute(nodes.m2, 'name', 'Member2PointerCheck');
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.update).to.include(nodes.m2);
                expect(client.getNode(nodes.v1).getPointerId('tempPtr')).to.equal(undefined);
                ui.remove();
            })
            .nodeify(done);
    });

    it('should terminate cleanly on self-pointer and mutual cycles and support switching/clearing', function (done) {
        var ui = createInteractiveUI(client),
            patterns = {};

        patterns[nodes.v2] = {children: 0, pointers: {ptrA: 0, selfRef: 0, cycle: 0}};

        ui.updateTerritory(patterns)
            .then(function (events) {
                var map = eventMap(events),
                    batch = ui.nextEventBatch();

                expect(map.load).to.have.members([nodes.v2, nodes.m3]);

                return writerUi.mutate(function () {
                    writerClient.startTransaction('create self and mutual pointer cycles');
                    writerClient.setPointer(nodes.v2, 'selfRef', nodes.v2);
                    writerClient.setPointer(nodes.v2, 'cycle', nodes.v1);
                    writerClient.setPointer(nodes.v1, 'cycle', nodes.v2);
                    writerClient.completeTransaction('create self and mutual pointer cycles');
                }).then(function () {
                    return batch;
                });
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.complete).to.equal(true);
                expect(map.update).to.include(nodes.v2);
                expect(map.load).to.eql([nodes.v1]);

                var nextPatterns = {};
                nextPatterns[nodes.v1] = {children: 0, pointers: {ptrA: 0, ptrB: 0}};
                return ui.updateTerritory(nextPatterns);
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.unload).to.have.members([nodes.v2, nodes.m3]);
                expect(map.load).to.have.members([nodes.m1, nodes.m2]);

                return ui.updateTerritory({});
            })
            .then(function (events) {
                var map = eventMap(events);
                expect(map.unload).to.have.members([nodes.v1, nodes.m1, nodes.m2]);

                return writerUi.mutate(function () {
                    writerClient.startTransaction('cleanup cycle pointers');
                    writerClient.delPointer(nodes.v2, 'selfRef');
                    writerClient.delPointer(nodes.v2, 'cycle');
                    writerClient.delPointer(nodes.v1, 'cycle');
                    writerClient.completeTransaction('cleanup cycle pointers');
                });
            })
            .then(function () {
                ui.remove();
            })
            .nodeify(done);
    });

    it('should merge cumulative pointer patterns across concurrent UIs', function (done) {
        var freshClient = createClient(gmeConfig.server.port),
            ui1,
            ui2,
            ui1Initial,
            ui2Initial,
            p1 = {},
            p2 = {};

        p1[nodes.v1] = {children: 0, pointers: 0};
        p2[nodes.v1] = {children: 0, pointers: {ptrA: 1}};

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

                expect(ui1Initial.load).to.have.members([nodes.v1, nodes.m1, nodes.m2]);
                expect(ui1Initial.load).to.not.include(nodes.p1);
                expect(ui2Initial.load).to.have.members([nodes.v1, nodes.m1, nodes.p1]);

                var ui1Commit = ui1.nextEventBatch(),
                    p3 = {};
                p3[nodes.v2] = {children: 0, pointers: {ptrA: 1}};

                writerClient.setAttribute(nodes.m1, 'name', 'Member1PointerConcurrent');
                return Q.all([ui1Commit, ui2.updateTerritory(p3)]);
            })
            .then(function (results) {
                expect(eventMap(results[0]).update).to.include(nodes.m1);
                expect(eventMap(results[1]).load).to.have.members([nodes.v2, nodes.m3, nodes.p3]);
                ui1.remove();
                ui2.remove();
                return Q.ninvoke(freshClient, 'disconnectFromDatabase');
            })
            .nodeify(done);
    });

    it('should batch roots, combined set/pointer targets, and children into 3 loadPaths waves from cold cache',
        function (done) {
            var coldClient = createClient(gmeConfig.server.port),
                loadCalls = [],
                projectObj,
                origLoadPaths,
                ui,
                patterns = {};

            patterns[nodes.v1] = {children: 0, sets: {setA: 1}, pointers: {ptrA: 1, ptrB: 0}};
            patterns[nodes.v2] = {children: 0, pointers: {ptrA: 0}};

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
                        nodes.p1,
                        nodes.p3
                    ]);
                    expect(map.load).to.not.include(nodes.p2);

                    // Wave 1: [v1, v2], Wave 2: deduplicated [m1, m2, m3], Wave 3: [p1, p3]
                    expect(loadCalls.length).to.equal(3);
                    expect(loadCalls[0]).to.have.members([nodes.v1, nodes.v2]);
                    expect(loadCalls[1]).to.have.members([nodes.m1, nodes.m2, nodes.m3]);
                    expect(loadCalls[2]).to.have.members([nodes.p1, nodes.p3]);

                    projectObj.loadPaths = origLoadPaths;
                    ui.remove();
                    return Q.ninvoke(coldClient, 'disconnectFromDatabase');
                })
                .nodeify(done);
        }
    );
});
