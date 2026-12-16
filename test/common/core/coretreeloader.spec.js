/*eslint-env node, mocha*/

/**
 * @author kecso / https://github.com/kecso
 */

var testFixture = require('../../_globals.js');

describe('tree loading functions', function () {
    'use strict';

    var gmeConfig = testFixture.getGmeConfig(),
        Q = testFixture.Q,
        expect = testFixture.expect,
        logger = testFixture.logger.fork('coretreeloader.spec'),
        storage,
        projectName = 'treeLoaderProj',
        core,
        project,
        rootNode,
        baseRootHash,
        gmeAuth,
        irNull;

    before(function (done) {
        testFixture.clearDBAndGetGMEAuth(gmeConfig, projectName)
            .then(function (gmeAuth_) {
                gmeAuth = gmeAuth_;
                storage = testFixture.getMemoryStorage(logger, gmeConfig, gmeAuth);
                return storage.openDatabase();
            })
            .then(function () {
                return testFixture.importProject(storage, {
                    projectSeed: 'seeds/SignalFlowSystem.webgmex',
                    projectName: projectName,
                    branchName: 'base',
                    gmeConfig: gmeConfig,
                    logger: logger
                });
            })
            .then(function (result) {
                core = result.core;
                project = result.project;
                rootNode = result.rootNode;
                baseRootHash = result.rootHash;
                return testFixture.importProject(storage, {
                    projectSeed: 'seeds/EmptyProject.webgmex',
                    projectName: 'TraverseNullNodes',
                    gmeConfig: gmeConfig,
                    logger: logger
                });
            })
            .then(function (result) {
                irNull = result;
            })
            .nodeify(done);
    });

    after(function (done) {
        Q.allDone([
            storage.closeDatabase(),
            gmeAuth.unload()
        ])
            .nodeify(done);
    });

    beforeEach(function (done) {
        //we load the base root always
        Q.nfcall(core.loadRoot, baseRootHash)
            .then(function (root) {
                rootNode = root;
            })
            .nodeify(done);
    });

    it('should traverse with default configuration', function (done) {
        var checkArray = [];
        core.traverse(rootNode, null, function (node, next) {
            checkArray.push(core.getPath(node));
            next();
        })
            .then(function () {
                expect(checkArray).to.have.length(118);
                expect(checkArray.indexOf('/-1')).not.to.equal(-1);
                expect(checkArray.indexOf('')).not.to.equal(-1);
            })
            .nodeify(done);
    });

    it('should traverse and exclude the root', function (done) {
        var checkArray = [];
        core.traverse(rootNode, {excludeRoot: true}, function (node, next) {
            checkArray.push(core.getPath(node));
            next();
        })
            .then(function () {
                expect(checkArray).to.have.length(117);
                expect(checkArray.indexOf('/-1')).not.to.equal(-1);
                expect(checkArray.indexOf('')).to.equal(-1);
            })
            .nodeify(done);
    });

    it('should traverse with minimal settings', function (done) {
        var checkArray = [];
        core.traverse(rootNode, {maxParallelLoad: 1}, function (node, next) {
            checkArray.push(core.getPath(node));
            next();
        })
            .then(function () {
                expect(checkArray).to.have.length(118);
                expect(checkArray.indexOf('/-1')).not.to.equal(-1);
                expect(checkArray.indexOf('')).not.to.equal(-1);
            })
            .nodeify(done);
    });

    it('should stop traverse on error', function (done) {
        var checkArray = [];
        core.traverse(rootNode, null, function (node, next) {
            checkArray.push(core.getPath(node));
            next(new Error('just one node can make it'));
        })
            .then(function () {
                throw new Error('should have provide error!');
            })
            .catch(function () {
                expect(checkArray).to.have.length(1);
            })
            .nodeify(done);
    });

    it('should traverse despite of error', function (done) {
        var checkArray = [];
        core.traverse(rootNode, {stopOnError: false}, function (node, next) {
            checkArray.push(core.getPath(node));
            next(new Error('all node can make it'));
        })
            .then(function () {
                throw new Error('should have provide error!');
            })
            .catch(function () {
                expect(checkArray).to.have.length(118);
            })
            .nodeify(done);
    });

    it('should respect order of traverse', function (done) {
        var arrayBFS = [],
            arrayDFS = [];
        core.traverse(rootNode, {order: 'BFS'}, function (node, next) {
            arrayBFS.push(core.getPath(node));
            next();
        })
            .then(function () {
                expect(arrayBFS).to.have.length(118);
                return core.traverse(rootNode, {order: 'DFS'}, function (node, next) {
                    arrayDFS.push(core.getPath(node));
                    next();
                });
            })
            .then(function () {
                expect(arrayDFS).to.have.length(118);
                expect(arrayBFS[50]).not.to.equal(arrayDFS[50]);
            })
            .nodeify(done);
    });

    // The order traverse promises, written as a plain walk over already loaded nodes.
    function getExpectedOrder(core, root, order) {
        var queue = core.getChildrenPaths(root),
            rootPath = core.getPath(root),
            result = [],
            path;

        queue.unshift(rootPath);
        return core.loadSubTree(root)
            .then(function (nodes) {
                var nodeByPath = {};

                nodes.forEach(function (node) {
                    nodeByPath[core.getPath(node)] = node;
                });

                while (queue.length > 0) {
                    path = queue.shift();
                    result.push(path);
                    if (path !== rootPath) {
                        core.getChildrenPaths(nodeByPath[path]).forEach(function (childPath) {
                            if (order === 'DFS') {
                                queue.unshift(childPath);
                            } else {
                                queue.push(childPath);
                            }
                        });
                    }
                }

                return result;
            });
    }

    function getTraverseOrder(core, root, options) {
        var result = [];

        return core.traverse(root, options, function (node, next) {
            result.push(core.getPath(node));
            next();
        })
            .then(function () {
                return result;
            });
    }

    // A core whose objects arrive after a delay that differs from object to object.
    function getSlowCore() {
        var Core = testFixture.requirejs('common/core/coreQ'),
            slowProject = Object.create(project);

        slowProject.loadObject = function (hash, callback) {
            setTimeout(function () {
                project.loadObject(hash, callback);
            }, parseInt(hash.substr(1, 4), 16) % 8);
        };

        return new Core(slowProject, {globConf: gmeConfig, logger: logger.fork('slowCore')});
    }

    it('should visit breadth first in the order of the children paths', function (done) {
        var expected;

        getExpectedOrder(core, rootNode, 'BFS')
            .then(function (expected_) {
                expected = expected_;
                expect(expected).to.have.length(118);
                return getTraverseOrder(core, rootNode, {order: 'BFS'});
            })
            .then(function (visited) {
                expect(visited).to.deep.equal(expected);
                return getTraverseOrder(core, rootNode, {order: 'BFS', maxParallelLoad: 1});
            })
            .then(function (visited) {
                expect(visited).to.deep.equal(expected);
                return getTraverseOrder(core, rootNode, null);
            })
            .then(function (visited) {
                expect(visited).to.deep.equal(expected);
            })
            .nodeify(done);
    });

    it('should visit depth first in the order it always had', function (done) {
        var expected;

        getExpectedOrder(core, rootNode, 'DFS')
            .then(function (expected_) {
                expected = expected_;
                expect(expected).to.have.length(118);
                return getTraverseOrder(core, rootNode, {order: 'DFS'});
            })
            .then(function (visited) {
                expect(visited).to.deep.equal(expected);
            })
            .nodeify(done);
    });

    it('should keep the order when the objects arrive in another order', function (done) {
        var slowCore = getSlowCore(),
            expectedBFS,
            expectedDFS;

        Q.all([getExpectedOrder(core, rootNode, 'BFS'), getExpectedOrder(core, rootNode, 'DFS')])
            .then(function (expected) {
                expectedBFS = expected[0];
                expectedDFS = expected[1];
                return slowCore.loadRoot(baseRootHash);
            })
            .then(function (slowRoot) {
                return getTraverseOrder(slowCore, slowRoot, {order: 'BFS'});
            })
            .then(function (visited) {
                expect(visited).to.deep.equal(expectedBFS);
                slowCore = getSlowCore();
                return slowCore.loadRoot(baseRootHash);
            })
            .then(function (slowRoot) {
                return getTraverseOrder(slowCore, slowRoot, {order: 'DFS'});
            })
            .then(function (visited) {
                expect(visited).to.deep.equal(expectedDFS);
            })
            .nodeify(done);
    });

    it('should not start a visit before traverse returns or inside next', function (done) {
        var isInside = false,
            hasReturned = false,
            visits = 0;

        core.traverse(rootNode, null, function (node, next) {
            expect(hasReturned).to.equal(true);
            expect(isInside).to.equal(false);
            isInside = true;
            visits += 1;
            next();
            isInside = false;
        }, function (err) {
            try {
                expect(err).to.equal(null);
                expect(isInside).to.equal(false);
                expect(visits).to.equal(118);
                done();
            } catch (e) {
                done(e);
            }
        });
        hasReturned = true;
    });

    it('should let other events run while it traverses', function (done) {
        var turns = 0,
            isTraversing = true,
            countTurn = function () {
                if (isTraversing) {
                    turns += 1;
                    setImmediate(countTurn);
                }
            };

        setImmediate(countTurn);
        // Every node is in memory and every visit finishes at once: nothing but traverse can give the turn.
        core.loadSubTree(rootNode)
            .then(function () {
                turns = 0;
                return core.traverse(rootNode, null, function (node, next) {
                    var until = Date.now() + 2;

                    while (Date.now() < until) {
                        // the work of the visit
                    }
                    next();
                });
            })
            .then(function () {
                isTraversing = false;
                // 118 visits of 2 ms.
                expect(turns).to.be.above(9);
            })
            .nodeify(done);
    });

    it('should traverse when the visits finish later and in another order', function (done) {
        var started = [],
            finished = [],
            ongoing = 0,
            maxOngoing = 0;

        core.traverse(rootNode, {maxParallelLoad: 5}, function (node, next) {
            var path = core.getPath(node);

            started.push(path);
            ongoing += 1;
            maxOngoing = Math.max(maxOngoing, ongoing);
            setTimeout(function () {
                ongoing -= 1;
                finished.push(path);
                next();
            }, started.length % 3);
        })
            .then(function () {
                return getExpectedOrder(core, rootNode, 'BFS');
            })
            .then(function (expected) {
                expect(maxOngoing).to.equal(5);
                expect(finished).to.have.length(118);
                expect(started.slice().sort()).to.deep.equal(expected.slice().sort());
            })
            .nodeify(done);
    });

    it('should not invoke visitFn with null nodes', function (done) {
        var cnt = 0,
            res1,
            basePath;

        function visitFn(node, next) {
            expect(node).to.not.equal(null);
            cnt += 1;
            next();
        }

        function makeCommitAndLoadNewRoot(rootNode, parentHash) {
            var persisted = irNull.core.persist(rootNode),
                newHash;

            return irNull.project.makeCommit(null, [parentHash], persisted.rootHash, persisted.objects, 'msg')
                .then(function (commitResult) {
                    newHash = commitResult.hash;
                    return irNull.core.loadRoot(persisted.rootHash);
                })
                .then(function (newRootNode) {
                    return {
                        rootNode: newRootNode,
                        commitHash: newHash
                    };
                });
        }

        irNull.core.loadByPath(irNull.rootNode, '/1')
            .then(function (fco) {
                var base = irNull.core.createNode({
                    parent: irNull.rootNode,
                    base: fco
                });

                basePath = irNull.core.getPath(base);

                irNull.core.createNode({
                    parent: irNull.rootNode,
                    base: base
                });

                cnt = 0;
                return irNull.core.traverse(irNull.rootNode, null, visitFn);
            })
            .then(function () {
                expect(cnt).to.equal(4);
                return makeCommitAndLoadNewRoot(irNull.rootNode, irNull.commitHash);
            })
            .then(function (result) {
                res1 = result;
                return irNull.core.loadByPath(res1.rootNode, basePath);
            })
            .then(function (baseNode) {
                irNull.core.deleteNode(baseNode);
                return makeCommitAndLoadNewRoot(res1.rootNode, res1.commitHash);
            })
            .then(function (result) {
                // After deletion of the base the visit should only find 2 nodes.
                cnt = 0;
                return irNull.core.traverse(result.rootNode, null, visitFn);
            })
            .then(function () {
                expect(cnt).to.equal(2);
            })
            .nodeify(done);

    });
});