/*eslint-env node, mocha*/
/**
 * A node with many relations among its descendants keeps them in overlay shards. A shard that is
 * new or changed since the last persist exists only in memory: it must stay with the node when
 * the node is loaded again, is detached by aging, is copied or is moved.
 */
var testFixture = require('../../_globals.js');

describe('core overlay shards not persisted yet', function () {
    'use strict';
    var gmeConfig = testFixture.getGmeConfig(),
        logger = testFixture.logger.fork('core.overlay.shards'),
        Q = testFixture.Q,
        expect = testFixture.expect,
        Core = testFixture.requirejs('common/core/core'),
        CONSTANTS = testFixture.requirejs('common/core/constants'),
        projectName = 'coreOverlayShardsTest',
        projectId = testFixture.projectName2Id(projectName),
        shardConfig = JSON.parse(JSON.stringify(gmeConfig)),
        COUNT = 23,
        storage,
        project,
        core,
        gmeAuth,
        savedTicks;

    before(function (done) {
        // Sharded from 5 relations on, 10 in a shard: 23 relations need at least three shards.
        shardConfig.core.overlayShardSize = 10;

        testFixture.clearDBAndGetGMEAuth(gmeConfig, projectName)
            .then(function (gmeAuth_) {
                gmeAuth = gmeAuth_;
                storage = testFixture.getMemoryStorage(logger, gmeConfig, gmeAuth);
                return storage.openDatabase();
            })
            .then(function () {
                return storage.createProject({projectName: projectName});
            })
            .then(function (dbProject) {
                project = dbProject;
                core = new Core(project, {globConf: shardConfig, logger: logger.fork('core')});
            })
            .nodeify(done);
    });

    after(function (done) {
        storage.deleteProject({projectId: projectId})
            .then(function () {
                return Q.allDone([storage.closeDatabase(), gmeAuth.unload()]);
            })
            .nodeify(done);
    });

    beforeEach(function () {
        savedTicks = CONSTANTS.MAX_TICKS;
    });

    afterEach(function () {
        CONSTANTS.MAX_TICKS = savedTicks;
    });

    // /F (the base of all), /busy, /other and `holder` with COUNT children: each child points to
    // the next one, so the relations are in the overlay of `holder`. `holder` is the root,
    // or /box, or /top/box.
    function build(where) {
        var root = core.createNode(),
            fco = core.createNode({parent: root, base: null, relid: 'F'}),
            model = {root: root, fco: fco, kids: []},
            i;

        model.busy = core.createNode({parent: root, base: fco, relid: 'busy'});
        model.other = core.createNode({parent: root, base: fco, relid: 'other'});
        if (where === 'root') {
            model.holder = root;
        } else if (where === 'nested') {
            model.top = core.createNode({parent: root, base: fco, relid: 'top'});
            model.holder = core.createNode({parent: model.top, base: fco, relid: 'box'});
        } else {
            model.holder = core.createNode({parent: root, base: fco, relid: 'box'});
        }

        for (i = 0; i < COUNT; i += 1) {
            model.kids.push(core.createNode({parent: model.holder, base: fco, relid: 'k' + i}));
        }
        for (i = 0; i < COUNT; i += 1) {
            core.setPointer(model.kids[i], 'next', model.kids[(i + 1) % COUNT]);
        }

        return model;
    }

    function relationsOf(kids) {
        return kids.filter(function (kid, i) {
            return core.getPointerPath(kid, 'next') ===
                core.getPath(core.getParent(kid)) + '/k' + ((i + 1) % kids.length);
        }).length;
    }

    function load(root, path) {
        return Q.ninvoke(core, 'loadByPath', root, path);
    }

    // The relations of the holder at `path`, as stored: read from a newly loaded root.
    function storedRelations(rootHash, path) {
        return Q.ninvoke(core, 'loadRoot', rootHash)
            .then(function (root) {
                return load(root, path);
            })
            .then(function (holder) {
                expect(holder).not.to.equal(null);
                return Q.ninvoke(core, 'loadChildren', holder);
            })
            .then(function (children) {
                var kids = [];
                children.forEach(function (child) {
                    var relid = core.getRelid(child);
                    if (relid.charAt(0) === 'k') {
                        kids[Number(relid.substring(1))] = child;
                    }
                });
                return relationsOf(kids);
            });
    }

    function persisted(root) {
        var result = core.persist(root);
        return Q.ninvoke(project, 'makeCommit', null, [], result.rootHash, result.objects, 'shards')
            .then(function () {
                return result.rootHash;
            });
    }

    // Other nodes are used until the nodes not touched are detached.
    function age(model) {
        var i;
        CONSTANTS.MAX_TICKS = 1;
        for (i = 0; i < 2 * CONSTANTS.MAX_AGE + 2; i += 1) {
            core.createNode({parent: model.busy, base: null, relid: 'c' + i});
        }
        CONSTANTS.MAX_TICKS = savedTicks;
    }

    it('keeps them when the node is loaded again (same object)', function (done) {
        var model = build();

        expect(model.holder.data.ovr.sharded).to.equal(true);
        expect(relationsOf(model.kids)).to.equal(COUNT);
        Q.ninvoke(core, 'loadChild', model.root, 'box')
            .then(function (again) {
                expect(again).to.equal(model.holder);
                expect(relationsOf(model.kids)).to.equal(COUNT);
                return load(model.root, '/box');
            })
            .then(function () {
                expect(relationsOf(model.kids)).to.equal(COUNT);
                core.setPointer(core.createNode({parent: model.holder, base: model.fco}), 'next', model.kids[0]);
                return persisted(model.root);
            })
            .then(function (rootHash) {
                return storedRelations(rootHash, '/box');
            })
            .then(function (stored) {
                expect(stored).to.equal(COUNT);
            })
            .nodeify(done);
    });

    it('keeps them when the root is loaded by path', function (done) {
        var model = build('root');

        expect(model.root.data.ovr.sharded).to.equal(true);
        load(model.root, '')
            .then(function (again) {
                expect(again).to.equal(model.root);
                expect(relationsOf(model.kids)).to.equal(COUNT);
                return persisted(model.root);
            })
            .then(function (rootHash) {
                return storedRelations(rootHash, '');
            })
            .then(function (stored) {
                expect(stored).to.equal(COUNT);
            })
            .nodeify(done);
    });

    it('keeps them after a persist and a change, when the node is loaded again', function (done) {
        var model = build();

        persisted(model.root)
            .then(function () {
                core.deletePointer(model.kids[3], 'next');
                core.setPointer(model.kids[3], 'next', model.kids[4]);
                core.setPointer(model.kids[3], 'other', model.other);
                return load(model.root, '/box');
            })
            .then(function () {
                expect(relationsOf(model.kids)).to.equal(COUNT);
                expect(core.getPointerPath(model.kids[3], 'other')).to.equal('/other');
                return persisted(model.root);
            })
            .then(function (rootHash) {
                return storedRelations(rootHash, '/box');
            })
            .then(function (stored) {
                expect(stored).to.equal(COUNT);
            })
            .nodeify(done);
    });

    it('keeps them when the node is detached by aging and persisted', function (done) {
        var model = build();

        age(model);
        expect(model.holder.children).to.equal(null);
        persisted(model.root)
            .then(function (rootHash) {
                return storedRelations(rootHash, '/box');
            })
            .then(function (stored) {
                expect(stored).to.equal(COUNT);
            })
            .nodeify(done);
    });

    it('keeps them when the node is detached by aging and loaded again as another object', function (done) {
        var model = build(),
            extra;

        age(model);
        expect(model.holder.children).to.equal(null);
        load(model.root, '/box')
            .then(function (twin) {
                expect(twin).not.to.equal(model.holder);
                // Through the nodes held from before and through the new object.
                expect(relationsOf(model.kids)).to.equal(COUNT);
                expect(core.getCollectionPaths(model.kids[1], 'next')).to.eql(['/box/k0']);
                extra = core.createNode({parent: twin, base: model.fco, relid: 'extra'});
                core.setPointer(extra, 'next', model.kids[0]);
                core.setPointer(model.kids[0], 'back', extra);
                expect(core.getPointerPath(extra, 'next')).to.equal('/box/k0');
                expect(core.getPointerPath(model.kids[0], 'back')).to.equal('/box/extra');
                expect(relationsOf(model.kids)).to.equal(COUNT);
                return persisted(model.root);
            })
            .then(function (rootHash) {
                return Q.all([
                    storedRelations(rootHash, '/box'),
                    Q.ninvoke(core, 'loadRoot', rootHash)
                        .then(function (root) {
                            return load(root, '/box/extra');
                        })
                ]);
            })
            .then(function (results) {
                expect(results[0]).to.equal(COUNT);
                expect(core.getPointerPath(results[1], 'next')).to.equal('/box/k0');
            })
            .nodeify(done);
    });

    it('keeps a change made through a detached node while its path is loaded again', function (done) {
        var model = build(),
            rootHash;

        persisted(model.root)
            .then(function (rootHash_) {
                rootHash = rootHash_;
                return Q.ninvoke(core, 'loadRoot', rootHash);
            })
            .then(function (root) {
                model.root = root;
                return Q.all([load(root, '/box'), load(root, '/busy'), load(root, '/other')]);
            })
            .then(function (nodes) {
                model.holder = nodes[0];
                model.busy = nodes[1];
                model.other = nodes[2];
                return Q.all([load(model.root, '/box/k3'), load(model.root, '/box/k4')]);
            })
            .then(function (kids) {
                age(model);
                expect(model.holder.children).to.equal(null);
                return load(model.root, '/box')
                    .then(function (twin) {
                        expect(twin).not.to.equal(model.holder);
                        // The change goes through the nodes held from before.
                        core.setPointer(kids[0], 'other', kids[1]);
                        expect(core.getPointerPath(kids[0], 'other')).to.equal('/box/k4');
                        return persisted(model.root);
                    });
            })
            .then(function (newHash) {
                return Q.all([
                    storedRelations(newHash, '/box'),
                    Q.ninvoke(core, 'loadRoot', newHash)
                        .then(function (root) {
                            return load(root, '/box/k3');
                        })
                ]);
            })
            .then(function (results) {
                expect(results[0]).to.equal(COUNT);
                expect(core.getPointerPath(results[1], 'other')).to.equal('/box/k4');
            })
            .nodeify(done);
    });

    it('keeps the shards of two roots with the same data apart', function (done) {
        var model = build(),
            rootHash,
            first,
            second;

        function kidsOf(root) {
            var loads = [],
                i;
            for (i = 0; i < COUNT; i += 1) {
                loads.push(load(root, '/box/k' + i));
            }
            return Q.all(loads);
        }

        persisted(model.root)
            .then(function (rootHash_) {
                rootHash = rootHash_;
                return Q.all([Q.ninvoke(core, 'loadRoot', rootHash), Q.ninvoke(core, 'loadRoot', rootHash)]);
            })
            .then(function (roots) {
                first = {root: roots[0]};
                second = {root: roots[1]};
                expect(first.root).not.to.equal(second.root);
                return Q.all([kidsOf(first.root), kidsOf(second.root)]);
            })
            .then(function (kids) {
                first.kids = kids[0];
                second.kids = kids[1];
                core.deletePointer(first.kids[5], 'next');
                core.setPointer(first.kids[6], 'extra', first.kids[7]);
                expect(relationsOf(first.kids)).to.equal(COUNT - 1);
                expect(relationsOf(second.kids)).to.equal(COUNT);
                expect(core.getPointerPath(second.kids[6], 'extra')).to.equal(undefined);
                expect(core.persist(second.root).rootHash).to.equal(rootHash);
                return persisted(first.root);
            })
            .then(function (changedHash) {
                expect(changedHash).not.to.equal(rootHash);
                expect(relationsOf(second.kids)).to.equal(COUNT);
                return Q.all([storedRelations(changedHash, '/box'), storedRelations(rootHash, '/box')]);
            })
            .then(function (stored) {
                expect(stored).to.eql([COUNT - 1, COUNT]);
            })
            .nodeify(done);
    });

    function copiedOrMoved(method, nested, persistFirst) {
        return function (done) {
            var model = build(nested ? 'nested' : undefined),
                from = nested ? '/top' : '/box',
                target,
                made,
                madePath;

            (persistFirst ? persisted(model.root) : Q())
                .then(function () {
                    target = core.createNode({parent: model.root, base: model.fco, relid: 'target'});
                    made = core[method](nested ? model.top : model.holder, target);
                    madePath = core.getPath(made) + (nested ? '/box' : '');
                    return load(model.root, madePath);
                })
                .then(function (holder) {
                    return Q.ninvoke(core, 'loadChildren', holder);
                })
                .then(function (children) {
                    var kids = [],
                        extra;
                    children.forEach(function (child) {
                        kids[Number(core.getRelid(child).substring(1))] = child;
                    });
                    expect(relationsOf(kids)).to.equal(COUNT);
                    if (method === 'copyNode') {
                        expect(relationsOf(model.kids)).to.equal(COUNT);
                    }
                    // Both can be changed, and the change of one is not a change of the other.
                    extra = core.createNode({parent: core.getParent(kids[0]), base: model.fco, relid: 'extra'});
                    core.setPointer(extra, 'next', kids[0]);
                    core.deletePointer(kids[2], 'next');
                    expect(relationsOf(kids)).to.equal(COUNT - 1);
                    if (method === 'copyNode') {
                        expect(relationsOf(model.kids)).to.equal(COUNT);
                    }
                    return persisted(model.root);
                })
                .then(function (rootHash) {
                    return Q.all([
                        storedRelations(rootHash, madePath),
                        method === 'copyNode' ? storedRelations(rootHash, from + (nested ? '/box' : '')) : null
                    ]);
                })
                .then(function (stored) {
                    expect(stored[0]).to.equal(COUNT - 1);
                    if (method === 'copyNode') {
                        expect(stored[1]).to.equal(COUNT);
                    }
                })
                .nodeify(done);
        };
    }

    it('keeps them in the copy of the node', copiedOrMoved('copyNode', false, false));
    it('keeps them in the copy of the parent of the node', copiedOrMoved('copyNode', true, false));
    it('keeps them when the node is moved', copiedOrMoved('moveNode', false, false));
    it('keeps them when the parent of the node is moved', copiedOrMoved('moveNode', true, false));
    it('keeps persisted shards in the copy of the node', copiedOrMoved('copyNode', false, true));
    it('keeps persisted shards when the node is moved', copiedOrMoved('moveNode', false, true));
    it('keeps persisted shards when the parent of the node is moved', copiedOrMoved('moveNode', true, true));
});
