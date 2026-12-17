/*eslint-env node, mocha*/
var testFixture = require('../../_globals.js');

describe('core setBase and the children of the node', function () {
    'use strict';
    var gmeConfig = testFixture.getGmeConfig(),
        logger = testFixture.logger.fork('core.setbase.children'),
        Q = testFixture.Q,
        expect = testFixture.expect,
        Core = testFixture.requirejs('common/core/core'),
        projectName = 'coreSetBaseChildrenTest',
        projectId = testFixture.projectName2Id(projectName),
        storage,
        project,
        core,
        warnings = [],
        gmeAuth;

    before(function (done) {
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
                var coreLogger = logger.fork('core'),
                    warn = coreLogger.warn;

                coreLogger.warn = function (message) {
                    warnings.push(message);
                    return warn.apply(coreLogger, arguments);
                };
                project = dbProject;
                core = new Core(project, {globConf: gmeConfig, logger: coreLogger});
            })
            .nodeify(done);
    });

    beforeEach(function () {
        warnings = [];
    });

    after(function (done) {
        storage.deleteProject({projectId: projectId})
            .then(function () {
                return Q.allDone([storage.closeDatabase(), gmeAuth.unload()]);
            })
            .nodeify(done);
    });

    function named(parent, base, relid, name) {
        var node = core.createNode({parent: parent, base: base, relid: relid});
        core.setAttribute(node, 'name', name);
        return node;
    }

    function load(root, path) {
        return Q.ninvoke(core, 'loadByPath', root, path);
    }

    function save(root) {
        var persisted = core.persist(root);
        return project.makeCommit(null, [], persisted.rootHash, persisted.objects, 'save')
            .then(function () {
                return persisted.rootHash;
            });
    }

    function reload(root) {
        return save(root).then(function (hash) {
            return Q.ninvoke(core, 'loadRoot', hash);
        });
    }

    /**
     * /F is the base of all. /S (child x) is the base of /D (children a, b) and of /L (children
     * u, b; its b is not the b of /D). /I is an instance of /D with
     *   k  created, relid free in /L
     *   u  created, relid used by /L
     *   a  data on the child inherited from /D only
     *   b  data on the child /D and /L each define
     *   x  data on the child both inherit from /S
     * Relations: /I/u -next-> /I/k, /I/k -back-> /I/u, /other -ref-> /I/u, and /inst is an
     * instance of /I/u. /I/u is in the META (so it is loaded with the root) unless `uNotInMeta`.
     */
    function build(uNotInMeta) {
        var root = core.createNode(),
            fco = named(root, null, 'F', 'FCO'),
            s = named(root, fco, 'S', 'S'),
            d,
            l,
            i,
            k,
            u,
            other;

        named(s, fco, 'x', 'x of S');
        d = named(root, s, 'D', 'D');
        named(d, fco, 'a', 'a of D');
        named(d, fco, 'b', 'b of D');
        l = named(root, s, 'L', 'L');
        named(l, fco, 'u', 'u of L');
        named(l, fco, 'b', 'b of L');
        i = named(root, d, 'I', 'I');
        k = named(i, fco, 'k', 'created k');
        u = named(i, fco, 'u', 'created u');
        other = named(root, fco, 'other', 'other');
        named(root, u, 'inst', 'instance of created u');

        core.setPointer(u, 'next', k);
        core.setPointer(k, 'back', u);
        core.setPointer(other, 'ref', u);
        core.addMember(root, 'MetaAspectSet', fco);
        if (!uNotInMeta) {
            core.addMember(root, 'MetaAspectSet', u);
        }

        return Q.all([load(root, '/I/a'), load(root, '/I/b'), load(root, '/I/x')])
            .then(function (images) {
                core.setAttribute(images[0], 'name', 'changed a');
                core.setAttribute(images[1], 'name', 'changed b');
                core.setAttribute(images[2], 'name', 'changed x');
                return {root: root, guids: {i: core.getGuid(i), k: core.getGuid(k), u: core.getGuid(u)}};
            });
    }

    function namesByRelid(children) {
        var result = {};
        children.forEach(function (child) {
            result[core.getRelid(child)] = core.getAttribute(child, 'name');
        });
        return result;
    }

    // What must hold after setBase(/I, /L), in this session and after a save and a load.
    function expectAfterNewBase(root, guids) {
        var moved;

        return load(root, '/I')
            .then(function (i) {
                expect(core.getPath(core.getBase(i)), 'base of /I').to.equal('/L');
                expect(core.getGuid(i), 'GUID of /I').to.equal(guids.i);
                return Q.ninvoke(core, 'loadChildren', i);
            })
            .then(function (children) {
                var names = namesByRelid(children),
                    relids = Object.keys(names),
                    movedRelid = relids.filter(function (relid) {
                        return names[relid] === 'created u';
                    });

                expect(names.k, 'the created child at a free relid').to.equal('created k');
                expect(names.u, 'the child of the new base').to.equal('u of L');
                expect(names.b, 'the child of the new base, the old data removed').to.equal('b of L');
                expect(names.x, 'the data on the child of the common base').to.equal('changed x');
                // The moved child may get the relid the removed data had.
                expect(relids.map(function (relid) {
                    return names[relid];
                }), 'the data on the child of the old base only').to.not.include('changed a');
                expect(movedRelid, 'the created child whose relid the new base uses').to.have.length(1);
                expect(relids).to.have.members(['k', 'u', 'b', 'x', movedRelid[0]]);

                children.forEach(function (child) {
                    if (core.getRelid(child) === 'k') {
                        expect(core.getGuid(child), 'GUID of the kept child').to.equal(guids.k);
                        expect(core.getPointerPath(child, 'back'), 'pointer to the moved child')
                            .to.equal('/I/' + movedRelid[0]);
                    } else if (core.getRelid(child) === movedRelid[0]) {
                        moved = child;
                    }
                });

                expect(core.getGuid(moved), 'GUID of the moved child').to.equal(guids.u);
                expect(core.getPointerPath(moved, 'next'), 'pointer of the moved child').to.equal('/I/k');
                expect(core.getPath(core.getBase(moved))).to.equal('/F');
                expect(core.isMetaNode(moved), 'the moved child is still in the META').to.equal(true);
                expect(Object.keys(core.getAllMetaNodes(root))).to.have.members(['/F', core.getPath(moved)]);
                expect(core.getMemberPaths(root, 'MetaAspectSet')).to.have.members(['/F', core.getPath(moved)]);

                return Q.all([load(root, '/other'), load(root, '/inst')]);
            })
            .then(function (nodes) {
                expect(core.getPointerPath(nodes[0], 'ref'), 'pointer from outside').to.equal(core.getPath(moved));
                expect(core.getPointerPath(nodes[1], 'base'), 'base pointer of the instance')
                    .to.equal(core.getPath(moved));
                expect(core.getPath(core.getBase(nodes[1])), 'loaded base of the instance')
                    .to.equal(core.getPath(moved));
            });
    }

    function setNewBase(root) {
        return Q.all([load(root, '/I'), load(root, '/L')])
            .then(function (nodes) {
                return Q.ninvoke(core, 'loadOwnChildren', nodes[0]).then(function (own) {
                    core.setBase(nodes[0], nodes[1]);
                    return own;
                });
            });
    }

    it('should keep created children, move one aside, and keep only data with a common source', function (done) {
        var model;

        build()
            .then(function (built) {
                model = built;
                return reload(model.root);
            })
            .then(function (root) {
                model.root = root;
                return setNewBase(root);
            })
            .then(function () {
                expect(warnings, 'one warning for the created child that got a new relid').to.have.length(1);
                expect(warnings[0]).to.equal('setBase of [/I] to [/L] gave a new relid to 1 created ' +
                    'child(ren): the new base has a child at [u]');
                return expectAfterNewBase(model.root, model.guids);
            })
            .then(function () {
                return reload(model.root);
            })
            .then(function (root) {
                return expectAfterNewBase(root, model.guids);
            })
            .nodeify(done);
    });

    it('should do the same on the nodes that built the model (no save and load in between)', function (done) {
        var model;

        build()
            .then(function (built) {
                model = built;
                return setNewBase(model.root);
            })
            .then(function () {
                return expectAfterNewBase(model.root, model.guids);
            })
            .then(function () {
                return reload(model.root);
            })
            .then(function (root) {
                return expectAfterNewBase(root, model.guids);
            })
            .nodeify(done);
    });

    it('should refuse, and change nothing, when a created child that has to move is not loaded', function (done) {
        var model;

        build(true)
            .then(function (built) {
                model = built;
                return reload(model.root);
            })
            .then(function (root) {
                model.root = root;
                return Q.all([load(root, '/I'), load(root, '/L')]);
            })
            .then(function (nodes) {
                expect(function () {
                    core.setBase(nodes[0], nodes[1]);
                }).to.throw(/load/i);
                expect(warnings, 'no warning when nothing moved').to.deep.equal([]);
                expect(core.getPath(core.getBase(nodes[0]))).to.equal('/D');
                return Q.ninvoke(core, 'loadChildren', nodes[0]);
            })
            .then(function (children) {
                expect(namesByRelid(children)).to.deep.equal({
                    k: 'created k',
                    u: 'created u',
                    a: 'changed a',
                    b: 'changed b',
                    x: 'changed x'
                });
            })
            .nodeify(done);
    });

    it('should keep the children of a node that had no base', function (done) {
        var root = core.createNode(),
            fco = named(root, null, 'F', 'FCO'),
            type = named(root, fco, 'T', 'T'),
            node = named(root, null, 'N', 'N'),
            free,
            taken,
            guids;

        named(type, fco, 'c', 'c of T');
        free = named(node, fco, 'f', 'created f');
        taken = named(node, fco, 'c', 'created c');
        guids = {free: core.getGuid(free), taken: core.getGuid(taken)};

        core.setBase(node, type);

        Q.ninvoke(core, 'loadChildren', node)
            .then(function (children) {
                var names = namesByRelid(children),
                    movedRelid = Object.keys(names).filter(function (relid) {
                        return names[relid] === 'created c';
                    });

                expect(names.f).to.equal('created f');
                expect(names.c).to.equal('c of T');
                expect(movedRelid).to.have.length(1);
                expect(Object.keys(names)).to.have.members(['f', 'c', movedRelid[0]]);
                children.forEach(function (child) {
                    if (core.getRelid(child) === 'f') {
                        expect(core.getGuid(child)).to.equal(guids.free);
                    } else if (core.getRelid(child) === movedRelid[0]) {
                        expect(core.getGuid(child)).to.equal(guids.taken);
                    }
                });
            })
            .nodeify(done);
    });

    it('should keep every child when the base is removed', function (done) {
        var model;

        build()
            .then(function (built) {
                model = built;
                return reload(model.root);
            })
            .then(function (root) {
                model.root = root;
                return load(root, '/I');
            })
            .then(function (i) {
                core.setBase(i, null);
                expect(warnings, 'no warning when nothing moved').to.deep.equal([]);
                expect(core.getBase(i)).to.equal(null);
                expect(core.getOwnChildrenRelids(i)).to.have.members(['k', 'u', 'a', 'b', 'x']);
            })
            .nodeify(done);
    });

    describe('loading again after setBase, without a commit', function () {
        /**
         * Everything a caller can read of the model, by path; every node is loaded again for it.
         */
        function dump(root) {
            return Q.ninvoke(core, 'loadSubTree', root)
                .then(function (nodes) {
                    var result = {};

                    nodes.forEach(function (node) {
                        var entry = {
                            guid: core.getGuid(node),
                            base: core.getBase(node) ? core.getPath(core.getBase(node)) : null,
                            parent: core.getParent(node) ? core.getPath(core.getParent(node)) : null,
                            children: core.getChildrenRelids(node).sort(),
                            ownChildren: core.getOwnChildrenRelids(node).sort(),
                            attributes: {},
                            pointers: {},
                            collections: {},
                            instances: core.getInstancePaths(node).sort(),
                            inMeta: core.isMetaNode(node)
                        };

                        core.getAttributeNames(node).forEach(function (name) {
                            entry.attributes[name] = core.getAttribute(node, name);
                        });
                        core.getPointerNames(node).forEach(function (name) {
                            entry.pointers[name] = core.getPointerPath(node, name);
                        });
                        core.getCollectionNames(node).forEach(function (name) {
                            entry.collections[name] = core.getCollectionPaths(node, name).sort();
                        });
                        result[core.getPath(node)] = entry;
                    });

                    return result;
                });
        }

        /**
         * The model of build(), and on top of it: /S/x has a child y, /M is an instance of /I (so
         * every child of /I has an inherited copy there), /Z is an instance of /I/x.
         */
        function buildMore() {
            return build()
                .then(function (result) {
                    return Q.all([load(result.root, '/S/x'), load(result.root, '/I'), load(result.root, '/I/x'),
                        load(result.root, '/F')])
                        .then(function (nodes) {
                            named(nodes[0], nodes[3], 'y', 'y of x of S');
                            named(result.root, nodes[1], 'M', 'M');
                            named(result.root, nodes[2], 'Z', 'Z');
                            return reload(result.root);
                        });
                });
        }

        it('should show the same model as a commit and a fresh load does', function (done) {
            var root,
                inSession;

            buildMore()
                .then(function (root_) {
                    root = root_;
                    // Everything is loaded before the change: these are the nodes that go stale.
                    return dump(root);
                })
                .then(function (before) {
                    expect(before['/I'].base).to.equal('/D');
                    expect(before['/M/a'].attributes.name).to.equal('changed a');
                    return Q.all([load(root, '/I'), load(root, '/L')]);
                })
                .then(function (nodes) {
                    core.setBase(nodes[0], nodes[1]);
                    return dump(root);
                })
                .then(function (dump_) {
                    inSession = dump_;
                    expect(inSession['/I'].base).to.equal('/L');
                    expect(inSession['/I/u'].attributes.name).to.equal('u of L');
                    expect(inSession['/M/u'].attributes.name).to.equal('u of L');
                    expect(inSession['/Z'].attributes.name).to.equal('Z');
                    expect(inSession['/Z'].base).to.equal('/I/x');
                    expect(inSession).to.not.have.property('/I/a');
                    expect(inSession).to.not.have.property('/M/a');
                    return reload(root);
                })
                .then(function (fresh) {
                    return dump(fresh);
                })
                .then(function (afterCommit) {
                    expect(Object.keys(inSession).sort()).to.deep.equal(Object.keys(afterCommit).sort());
                    Object.keys(afterCommit).forEach(function (path) {
                        expect(inSession[path], path).to.deep.equal(afterCommit[path]);
                    });
                })
                .nodeify(done);
        });

        it('should reject the nodes loaded before the change until they are loaded again', function (done) {
            var root,
                paths = ['/I', '/L', '/M', '/other', '/D/a', '/I/k', '/M/k',
                    '/I/u', '/I/x', '/I/x/y', '/I/a', '/M/x', '/M/a', '/Z'],
                valid = paths.slice(0, 7),
                stale = paths.slice(7),
                nodes = {};

            buildMore()
                .then(function (root_) {
                    root = root_;
                    return Q.all(paths.map(function (path) {
                        return load(root, path);
                    }));
                })
                .then(function (loaded) {
                    paths.forEach(function (path, index) {
                        nodes[path] = loaded[index];
                    });
                    return Q.ninvoke(core, 'loadOwnChildren', nodes['/I']);
                })
                .then(function () {
                    core.setBase(nodes['/I'], nodes['/L']);

                    // What was not bound to the old base is used on.
                    valid.forEach(function (path) {
                        expect(core.getAttribute(nodes[path], 'name'), path).to.be.a('string');
                    });
                    expect(core.getPath(core.getBase(nodes['/I']))).to.equal('/L');
                    expect(core.getAttribute(nodes['/I/k'], 'name')).to.equal('created k');
                    expect(core.getAttribute(nodes['/M/k'], 'name')).to.equal('created k');

                    // What was: reading, writing, and loading from it all throw.
                    stale.forEach(function (path) {
                        expect(function () {
                            core.getAttribute(nodes[path], 'name');
                        }, path).to.throw(/loaded before the base of \[\/I\] was changed: load it again/);
                        expect(function () {
                            core.setAttribute(nodes[path], 'name', 'written through a stale node');
                        }, path).to.throw(/load it again/);
                        expect(function () {
                            core.getPath(nodes[path]);
                        }, path).to.throw(/load it again/);
                    });

                    return Q.ninvoke(core, 'loadChild', nodes['/I/x'], 'y')
                        .then(function () {
                            throw new Error('loading from a stale node should have failed');
                        }, function (err) {
                            expect(err.message).to.match(/load it again/);
                        });
                })
                .then(function () {
                    return Q.all(['/I/x', '/I/x/y', '/M/x', '/Z', '/I/u', '/I/a', '/M/a'].map(function (path) {
                        return load(root, path);
                    }));
                })
                .then(function (again) {
                    expect(core.getAttribute(again[0], 'name')).to.equal('changed x');
                    expect(core.getPath(core.getBase(again[0]))).to.equal('/L/x');
                    expect(core.getAttribute(again[1], 'name')).to.equal('y of x of S');
                    expect(core.getPath(core.getBase(again[1]))).to.equal('/L/x/y');
                    expect(core.getAttribute(again[2], 'name')).to.equal('changed x');
                    expect(core.getAttribute(again[3], 'name')).to.equal('Z');
                    expect(core.getPath(core.getBase(again[3]))).to.equal('/I/x');
                    expect(core.getAttribute(again[4], 'name')).to.equal('u of L');
                    expect(again[5]).to.equal(null);
                    expect(again[6]).to.equal(null);

                    // Nothing was written through the stale nodes.
                    core.setAttribute(again[0], 'name', 'changed again');
                    expect(core.getAttribute(again[2], 'name')).to.equal('changed again');
                })
                .nodeify(done);
        });

        it('should drop a node whose base goes with the change, in the session as after a commit', function (done) {
            var root,
                held;

            // /W is an instance of /I/a and /V of /M/a (the copy of /I/a in /M): /L has no child a.
            buildMore()
                .then(function (root_) {
                    root = root_;
                    return Q.all([load(root, '/I/a'), load(root, '/M/a'), load(root, '/F')]);
                })
                .then(function (nodes) {
                    named(named(root, nodes[0], 'W', 'W'), nodes[2], 'w', 'created in W');
                    named(root, nodes[1], 'V', 'V');
                    return reload(root);
                })
                .then(function (root_) {
                    root = root_;
                    return Q.all(['/I', '/L', '/W', '/V', '/W/w'].map(function (path) {
                        return load(root, path);
                    }));
                })
                .then(function (nodes) {
                    held = nodes.slice(2);
                    expect(core.getPath(core.getBase(held[0]))).to.equal('/I/a');
                    expect(core.getPath(core.getBase(held[1]))).to.equal('/M/a');

                    core.setBase(nodes[0], nodes[1]);

                    // The nodes that were loaded cannot be used, not even to give them another base.
                    held.forEach(function (node) {
                        expect(function () {
                            core.getAttribute(node, 'name');
                        }).to.throw(/loaded before the base of \[\/I\] was changed: load it again/);
                    });
                    expect(function () {
                        core.setBase(held[0], nodes[1]);
                    }).to.throw(/load it again/);

                    return Q.all(['/W', '/V', '/W/w'].map(function (path) {
                        return load(root, path);
                    }));
                })
                .then(function (again) {
                    expect(again).to.deep.equal([null, null, null]);
                    expect(core.getChildrenRelids(root)).to.not.include('W').and.not.include('V');
                    return reload(root);
                })
                .then(function (fresh) {
                    expect(core.getChildrenRelids(fresh)).to.not.include('W').and.not.include('V');
                    return Q.all(['/W', '/V', '/I'].map(function (path) {
                        return load(fresh, path);
                    }));
                })
                .then(function (afterCommit) {
                    expect(afterCommit[0]).to.equal(null);
                    expect(afterCommit[1]).to.equal(null);
                    expect(core.getPath(core.getBase(afterCommit[2]))).to.equal('/L');
                })
                .nodeify(done);
        });

        it('should not give a relid that goes with the old base to a child that moves or is created', function (done) {
            var RANDOM = testFixture.requirejs('common/util/random'),
                generateRelid = RANDOM.generateRelid,
                paths = ['/I/a', '/M/a', '/V'],
                root;

            function loadAll(from) {
                return Q.all(paths.map(function (path) {
                    return load(from, path);
                }));
            }

            // /V is an instance of /M/a, the copy of /I/a in /M: /L has no child a.
            buildMore()
                .then(function (root_) {
                    root = root_;
                    return load(root, '/M/a');
                })
                .then(function (a) {
                    named(root, a, 'V', 'V');
                    return reload(root);
                })
                .then(function (root_) {
                    root = root_;
                    return Q.all(['/I', '/L', '/M', '/F'].map(function (path) {
                        return load(root, path);
                    }));
                })
                .then(function (nodes) {
                    var created;

                    // The generator gives [a] when it may; left alone it does that by chance.
                    RANDOM.generateRelid = function (takenRelids, minimalLength) {
                        if (Object.hasOwn(takenRelids, 'a') || minimalLength > 1) {
                            return generateRelid(takenRelids, minimalLength);
                        }
                        return 'a';
                    };
                    try {
                        core.setBase(nodes[0], nodes[1]);
                        created = core.createNode({parent: nodes[0], base: nodes[3]});
                    } finally {
                        RANDOM.generateRelid = generateRelid;
                    }

                    expect(core.getRelid(created)).to.not.equal('a');
                    expect(core.getChildrenRelids(nodes[0])).to.not.include('a');
                    return loadAll(root);
                })
                .then(function (again) {
                    expect(again).to.deep.equal([null, null, null]);
                    return reload(root);
                })
                .then(function (fresh) {
                    return loadAll(fresh);
                })
                .then(function (afterCommit) {
                    expect(afterCommit).to.deep.equal([null, null, null]);
                })
                .nodeify(done);
        });

        // /W is an instance of /I/a, /X of /W and /Y of /X: whichever of them is loaded first.
        function rejectsChainOfInstances(order) {
            return function (done) {
                var root;

                buildMore()
                    .then(function (root_) {
                        root = root_;
                        return load(root, '/I/a');
                    })
                    .then(function (a) {
                        named(root, named(root, named(root, a, 'W', 'W'), 'X', 'X'), 'Y', 'Y');
                        return reload(root);
                    })
                    .then(function (root_) {
                        root = root_;
                        // /M is loaded for the check of the inherited copies of /I/u.
                        return Q.all(['/I', '/L', '/M'].concat(order).map(function (path) {
                            return load(root, path);
                        }));
                    })
                    .then(function (nodes) {
                        core.setBase(nodes[0], nodes[1]);

                        nodes.slice(3).forEach(function (node) {
                            expect(function () {
                                core.getAttribute(node, 'name');
                            }).to.throw(/loaded before the base of \[\/I\] was changed: load it again/);
                        });
                    })
                    .nodeify(done);
            };
        }

        it('should reject every node of a chain of instances (loaded from the first on)',
            rejectsChainOfInstances(['/W', '/X', '/Y']));
        it('should reject every node of a chain of instances (loaded from the last on)',
            rejectsChainOfInstances(['/Y', '/X', '/W']));
        it('should reject every node of a chain of instances (loaded in a mixed order)',
            rejectsChainOfInstances(['/X', '/Y', '/W']));
    });

    describe('inherited copies of a created child that has to move', function () {
        /**
         * /T (child c) is the new base. /B/N has a created child c, so that child has to move. Its
         * inherited copies: /M/c (/M is an instance of /B/N), /M2/c (/M2 is an instance of /M) and
         * /B2/N/c (/B2 is an instance of /B). `change` puts something of its own on one of them.
         */
        function build(change) {
            var root = core.createNode(),
                fco = named(root, null, 'F', 'FCO'),
                type = named(root, fco, 'T', 'T'),
                box = named(root, fco, 'B', 'B'),
                node = named(box, fco, 'N', 'N'),
                instance,
                other;

            named(type, fco, 'c', 'c of T');
            named(node, fco, 'c', 'created c');
            instance = named(root, node, 'M', 'M');
            named(root, instance, 'M2', 'M2');
            named(root, box, 'B2', 'B2');
            other = named(root, fco, 'other', 'other');

            return Q.all([load(root, '/M/c'), load(root, '/M2/c'), load(root, '/B2/N/c')])
                .then(function (copies) {
                    if (change === 'data in the instance') {
                        core.setAttribute(copies[0], 'name', 'changed in M');
                    } else if (change === 'data in the instance of the instance') {
                        core.setAttribute(copies[1], 'name', 'changed in M2');
                    } else if (change === 'data in the copy inside the instance of the container') {
                        core.setAttribute(copies[2], 'name', 'changed in B2');
                    } else if (change === 'a pointer to the copy') {
                        core.setPointer(other, 'ref', copies[0]);
                    } else if (change === 'a pointer from the copy') {
                        core.setPointer(copies[1], 'ref', other);
                    } else if (change === 'an instance of the copy') {
                        named(root, copies[2], 'Z', 'Z');
                    }
                    return reload(root);
                });
        }

        function loadAll(root, paths) {
            return Q.all(paths.map(function (path) {
                return load(root, path);
            })).then(function (nodes) {
                return Q.ninvoke(core, 'loadOwnChildren', nodes[0]).then(function () {
                    return nodes;
                });
            });
        }

        function childNames(root, path) {
            return load(root, path)
                .then(function (node) {
                    return Q.ninvoke(core, 'loadChildren', node);
                })
                .then(function (children) {
                    return namesByRelid(children);
                });
        }

        function expectMoved(root) {
            var movedRelid;

            return childNames(root, '/B/N')
                .then(function (names) {
                    movedRelid = Object.keys(names).filter(function (relid) {
                        return names[relid] === 'created c';
                    })[0];
                    expect(movedRelid).to.be.a('string');
                    expect(names).to.deep.equal({c: 'c of T', [movedRelid]: 'created c'});
                    return Q.all([childNames(root, '/M'), childNames(root, '/M2'), childNames(root, '/B2/N')]);
                })
                .then(function (copies) {
                    copies.forEach(function (names) {
                        expect(names).to.deep.equal({c: 'c of T', [movedRelid]: 'created c'});
                    });
                });
        }

        function expectUnchanged(root) {
            return load(root, '/B/N')
                .then(function (node) {
                    expect(core.getPath(core.getBase(node))).to.equal('/F');
                    return childNames(root, '/B/N');
                })
                .then(function (names) {
                    expect(names).to.deep.equal({c: 'created c'});
                });
        }

        it('should move the child when none of its inherited copies holds anything', function (done) {
            var root;

            build()
                .then(function (root_) {
                    // A copy that was loaded, and one that was saved after that, still hold nothing.
                    return Q.all([load(root_, '/M/c'), load(root_, '/M')])
                        .then(function (nodes) {
                            core.setAttribute(nodes[1], 'name', 'M renamed');
                            return reload(root_);
                        });
                })
                .then(function (root_) {
                    root = root_;
                    return loadAll(root, ['/B/N', '/T', '/M', '/M2', '/B2', '/M/c', '/M2/c', '/B2/N/c']);
                })
                .then(function (nodes) {
                    core.setBase(nodes[0], nodes[1]);
                    return expectMoved(root);
                })
                .then(function () {
                    return reload(root);
                })
                .then(function (root_) {
                    return expectMoved(root_);
                })
                .nodeify(done);
        });

        [
            {change: 'data in the instance', copy: '/M/c'},
            {change: 'data in the instance of the instance', copy: '/M2/c'},
            {change: 'data in the copy inside the instance of the container', copy: '/B2/N/c'},
            {change: 'a pointer to the copy', copy: '/M/c'},
            {change: 'a pointer from the copy', copy: '/M2/c'},
            {change: 'an instance of the copy', copy: '/B2/N/c'}
        ].forEach(function (testCase) {
            it('should refuse, and change nothing, with ' + testCase.change, function (done) {
                var root;

                build(testCase.change)
                    .then(function (root_) {
                        root = root_;
                        // A copy is only checked when it is loaded.
                        return loadAll(root, ['/B/N', '/T', '/M', '/M2', '/B2', '/B2/N', '/M/c', '/M2/c', '/B2/N/c']);
                    })
                    .then(function (nodes) {
                        var error = null;
                        try {
                            core.setBase(nodes[0], nodes[1]);
                        } catch (e) {
                            error = e;
                        }
                        expect(error).to.not.equal(null);
                        expect(error.message).to.include('inherited copies hold');
                        expect(error.message).to.include('[' + testCase.copy + ']');
                        return expectUnchanged(root);
                    })
                    .nodeify(done);
            });
        });

        it('should refuse while a node on the way to an inherited copy is not loaded', function (done) {
            var root;

            build()
                .then(function (root_) {
                    root = root_;
                    return loadAll(root, ['/B/N', '/T']);
                })
                .then(function (nodes) {
                    var error = null;
                    try {
                        core.setBase(nodes[0], nodes[1]);
                    } catch (e) {
                        error = e;
                    }
                    expect(error).to.not.equal(null);
                    expect(error.message).to.include('load [/M, /B2] first');
                    return expectUnchanged(root);
                })
                .then(function () {
                    return loadAll(root, ['/B/N', '/T', '/M', '/B2']);
                })
                .then(function (nodes) {
                    expect(function () {
                        core.setBase(nodes[0], nodes[1]);
                    }).to.throw('load [/M2] first');
                    return loadAll(root, ['/B/N', '/T', '/M', '/M2', '/B2']);
                })
                .then(function (nodes) {
                    core.setBase(nodes[0], nodes[1]);
                    return expectMoved(root);
                })
                .nodeify(done);
        });
    });
});
