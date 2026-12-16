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

    // ---- Several nodes that get their first shards in the same transaction.

    // Adds holders with COUNT children each to the model. In holder number j the child i points
    // to the child i + j, so the relations of one holder cannot pass for those of another.
    // With `up`, the child i of a holder that is inside another holder points to the child i of
    // that one as well (a relation in the overlay of the outer holder). A path is given after
    // the path of its parent, and the parent is the root or a holder.
    function addHolders(model, paths, up) {
        var added = [],
            i;

        paths.forEach(function (path) {
            var outer = model.byPath[path.substring(0, path.lastIndexOf('/'))] || null,
                holder = {
                    path: path,
                    step: model.holders.length + 1,
                    outer: up === true ? outer : null,
                    kids: []
                },
                k;

            holder.node = core.createNode({
                parent: outer ? outer.node : model.root,
                base: model.fco,
                relid: path.substring(path.lastIndexOf('/') + 1)
            });
            for (k = 0; k < COUNT; k += 1) {
                holder.kids.push(core.createNode({parent: holder.node, base: model.fco, relid: 'k' + k}));
            }
            model.byPath[path] = holder;
            model.holders.push(holder);
            added.push(holder);
        });

        // In turns: the holders get their first shard, and every later one, one after the other.
        function relate(holder) {
            core.setPointer(holder.kids[i], 'next', holder.kids[(i + holder.step) % COUNT]);
            if (holder.outer) {
                core.setPointer(holder.kids[i], 'up', holder.outer.kids[i]);
            }
        }

        for (i = 0; i < COUNT; i += 1) {
            added.forEach(relate);
        }

        return added;
    }

    function buildMany(paths, up) {
        var root = core.createNode(),
            model = {
                root: root,
                fco: core.createNode({parent: root, base: null, relid: 'F'}),
                holders: [],
                byPath: {}
            };

        model.busy = core.createNode({parent: root, base: model.fco, relid: 'busy'});
        model.other = core.createNode({parent: root, base: model.fco, relid: 'other'});
        addHolders(model, paths, up);

        return model;
    }

    // The shards of the node that exist only in memory.
    function unsavedShards(node) {
        var ovr = node.data.ovr;

        expect(ovr.sharded).to.equal(true);
        return Object.keys(ovr).filter(function (shardId) {
            return ovr[shardId] === null;
        }).length;
    }

    // What a holder has when nothing is lost and nothing is changed.
    function full(holder) {
        return {next: COUNT, up: holder.outer ? COUNT : 0, base: COUNT, extra: 0};
    }

    // What the holders have, read through the given children (one list for each holder). The
    // paths are taken from where the children are, so this reads a copy of the holders as well.
    function countsFor(model, kidsOfHolders) {
        return model.holders.map(function (holder, j) {
            var kids = kidsOfHolders[j],
                counts = {next: 0, up: 0, base: 0, extra: 0},
                path = core.getPath(core.getParent(kids[0])),
                outerPath = core.getPath(core.getParent(core.getParent(kids[0])));

            kids.forEach(function (kid, i) {
                if (core.getPointerPath(kid, 'next') === path + '/k' + ((i + holder.step) % COUNT)) {
                    counts.next += 1;
                }
                if (holder.outer && core.getPointerPath(kid, 'up') === outerPath + '/k' + i) {
                    counts.up += 1;
                }
                if (core.getPointerPath(kid, 'base') === '/F') {
                    counts.base += 1;
                }
            });
            if (core.getPointerPath(kids[0], 'extra') === path + '/k1') {
                counts.extra += 1;
            }

            return counts;
        });
    }

    function heldKids(model) {
        return model.holders.map(function (holder) {
            return holder.kids;
        });
    }

    // The children k0, k1, ... of every holder, loaded from `root`. With `from` and `to` the
    // holders are looked for where a copy or a move of the node at `from` has put them.
    function loadKids(root, model, from, to) {
        return Q.all(model.holders.map(function (holder) {
            return load(root, from ? to + holder.path.substring(from.length) : holder.path)
                .then(function (node) {
                    expect(node).not.to.equal(null);
                    return Q.ninvoke(core, 'loadChildren', node);
                })
                .then(function (children) {
                    var kids = [];

                    children.forEach(function (child) {
                        var relid = core.getRelid(child);
                        if (/^k\d+$/.test(relid)) {
                            kids[Number(relid.substring(1))] = child;
                        }
                    });
                    expect(Object.keys(kids)).to.have.length(COUNT);

                    return kids;
                });
        }));
    }

    // What the holders have as stored: read from a newly loaded root.
    function storedCounts(rootHash, model, from, to) {
        return Q.ninvoke(core, 'loadRoot', rootHash)
            .then(function (root) {
                return loadKids(root, model, from, to);
            })
            .then(function (kids) {
                return countsFor(model, kids);
            });
    }

    function expectFirstShardsEverywhere(model) {
        expect(unsavedShards(model.root)).to.be.at.least(2);
        model.holders.forEach(function (holder) {
            expect(unsavedShards(holder.node)).to.be.at.least(2);
        });
        expect(countsFor(model, heldKids(model))).to.eql(model.holders.map(full));
    }

    // `how`: 'persist' - nothing happens before the persist; 'reload' - every holder is loaded
    // again; 'age' - every holder is detached by aging; 'twin' - every holder is detached by
    // aging and loaded again as another object. After a load every holder gets one more
    // relation and the last holder loses one.
    function severalNodes(paths, how, up) {
        return function (done) {
            var model = buildMany(paths, up),
                expected = model.holders.map(full);

            expectFirstShardsEverywhere(model);

            Q()
                .then(function () {
                    if (how === 'age' || how === 'twin') {
                        age(model);
                        model.holders.forEach(function (holder) {
                            expect(holder.node.children).to.equal(null);
                        });
                    }
                    if (how === 'persist' || how === 'age') {
                        return;
                    }

                    // One after the other, then all of them at once (with their children).
                    return model.holders.reduce(function (sofar, holder) {
                        return sofar
                            .then(function () {
                                return load(model.root, holder.path);
                            })
                            .then(function (node) {
                                expect(node === holder.node).to.equal(how === 'reload');
                            });
                    }, Q())
                        .then(function () {
                            return loadKids(model.root, model);
                        })
                        .then(function (kids) {
                            var last = model.holders.length - 1;

                            expect(countsFor(model, kids)).to.eql(expected);
                            expect(countsFor(model, heldKids(model))).to.eql(expected);

                            kids.forEach(function (kidsOfHolder, j) {
                                core.setPointer(kidsOfHolder[0], 'extra', kidsOfHolder[1]);
                                expected[j].extra = 1;
                            });
                            core.deletePointer(kids[last][2], 'next');
                            expected[last].next -= 1;

                            expect(countsFor(model, kids)).to.eql(expected);
                            expect(countsFor(model, heldKids(model))).to.eql(expected);
                        });
                })
                .then(function () {
                    return persisted(model.root);
                })
                .then(function (rootHash) {
                    return storedCounts(rootHash, model);
                })
                .then(function (stored) {
                    expect(stored).to.eql(expected);
                })
                .nodeify(done);
        };
    }

    var SIBLINGS = ['/a', '/b', '/c'],
        NESTED = ['/a', '/a/b', '/a/b/c'];

    it('keeps the first shards of several nodes of one transaction', severalNodes(SIBLINGS, 'persist'));
    it('keeps them when the nodes are loaded again', severalNodes(SIBLINGS, 'reload'));
    it('keeps them when the nodes are detached by aging and persisted', severalNodes(SIBLINGS, 'age'));
    it('keeps them when the nodes are detached by aging and loaded again as other objects',
        severalNodes(SIBLINGS, 'twin'));

    it('keeps the first shards of nodes inside each other', severalNodes(NESTED, 'persist', true));
    it('keeps them when the nodes inside each other are loaded again', severalNodes(NESTED, 'reload', true));
    it('keeps them when the nodes inside each other are detached by aging and persisted',
        severalNodes(NESTED, 'age', true));
    it('keeps them when the nodes inside each other are detached by aging and loaded again as other objects',
        severalNodes(NESTED, 'twin', true));

    // /top with two holders in it, a holder itself: copied or moved before the first persist.
    function severalNodesCopiedOrMoved(method) {
        return function (done) {
            var model = buildMany(['/top', '/top/a', '/top/b'], true),
                all = model.holders.map(full),
                expected = model.holders.map(full),
                isCopy = method === 'copyNode',
                target,
                madePath;

            expectFirstShardsEverywhere(model);
            target = core.createNode({parent: model.root, base: model.fco, relid: 'target'});
            madePath = core.getPath(core[method](model.holders[0].node, target));

            loadKids(model.root, model, '/top', madePath)
                .then(function (kids) {
                    expect(countsFor(model, kids)).to.eql(all);
                    if (isCopy) {
                        expect(countsFor(model, heldKids(model))).to.eql(all);
                    }

                    // One holder of the three is changed, where the copy or the move has put it.
                    core.setPointer(kids[1][0], 'extra', kids[1][1]);
                    core.deletePointer(kids[1][2], 'next');
                    expected[1].extra = 1;
                    expected[1].next -= 1;

                    expect(countsFor(model, kids)).to.eql(expected);
                    if (isCopy) {
                        expect(countsFor(model, heldKids(model))).to.eql(all);
                    }

                    return persisted(model.root);
                })
                .then(function (rootHash) {
                    return Q.all([
                        storedCounts(rootHash, model, '/top', madePath),
                        isCopy ? storedCounts(rootHash, model) : null
                    ]);
                })
                .then(function (stored) {
                    expect(stored[0]).to.eql(expected);
                    if (isCopy) {
                        expect(stored[1]).to.eql(all);
                    }
                })
                .nodeify(done);
        };
    }

    it('keeps the first shards of several nodes in the copy of their parent', severalNodesCopiedOrMoved('copyNode'));
    it('keeps the first shards of several nodes when their parent is moved', severalNodesCopiedOrMoved('moveNode'));

    it('keeps the first shards of a node next to changed and unchanged persisted shards of others', function (done) {
        var model = buildMany(['/a', '/b']),
            expected;

        expectFirstShardsEverywhere(model);
        persisted(model.root)
            .then(function () {
                // One transaction: /c gets its first shards, /a gets a changed one, /b none.
                addHolders(model, ['/c']);
                core.deletePointer(model.holders[0].kids[2], 'next');
                expected = model.holders.map(full);
                expected[0].next -= 1;

                expect(unsavedShards(model.holders[2].node)).to.be.at.least(2);
                expect(unsavedShards(model.holders[0].node)).to.equal(1);
                expect(unsavedShards(model.holders[1].node)).to.equal(0);
                expect(countsFor(model, heldKids(model))).to.eql(expected);

                return loadKids(model.root, model);
            })
            .then(function (kids) {
                expect(countsFor(model, kids)).to.eql(expected);
                age(model);

                return persisted(model.root);
            })
            .then(function (rootHash) {
                return storedCounts(rootHash, model);
            })
            .then(function (stored) {
                expect(stored).to.eql(expected);
            })
            .nodeify(done);
    });
});
