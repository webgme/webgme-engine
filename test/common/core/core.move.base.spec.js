/*eslint-env node, mocha*/
/**
 * Moving a node must not leave loaded nodes with a stale base: a node loaded before the
 * move whose base is the moved node, or a node under it, must report the moved object
 * (getBase and inherited reads), as its base pointer already does.
 */
var testFixture = require('../../_globals.js');

describe('core moveNode, bases of loaded nodes', function () {
    'use strict';
    var gmeConfig = testFixture.getGmeConfig(),
        logger = testFixture.logger.fork('core.move.base'),
        Q = testFixture.Q,
        expect = testFixture.expect,
        Core = testFixture.requirejs('common/core/core'),
        projectName = 'coreMoveBaseTest',
        projectId = testFixture.projectName2Id(projectName),
        storage,
        project,
        core,
        gmeAuth,
        rootHash;

    // root: F (fco), a/T (type, owns f with name 'f-name'), b (container), i (instance of /a/T),
    // g (instance of /a/T/f)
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
                var root, fco, a, t, f, persisted;
                project = dbProject;
                core = new Core(project, {globConf: gmeConfig, logger: logger.fork('core')});
                root = core.createNode();
                fco = core.createNode({parent: root, base: null, relid: 'F'});
                a = core.createNode({parent: root, base: fco, relid: 'a'});
                t = core.createNode({parent: a, base: fco, relid: 'T'});
                f = core.createNode({parent: t, base: fco, relid: 'f'});
                core.setAttribute(f, 'name', 'f-name');
                core.createNode({parent: root, base: fco, relid: 'b'});
                core.createNode({parent: root, base: t, relid: 'i'});
                core.createNode({parent: root, base: f, relid: 'g'});
                persisted = core.persist(root);
                rootHash = persisted.rootHash;
                return Q.ninvoke(project, 'makeCommit', null, [], rootHash, persisted.objects, 'move base');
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

    function load(root, path) {
        return Q.ninvoke(core, 'loadByPath', root, path);
    }

    it('re-binds the base of an instance loaded before its type moves', function () {
        var root, i, iF, g;
        return Q.ninvoke(core, 'loadRoot', rootHash)
            .then(function (r) {
                root = r;
                return Q.all([load(root, '/i'), load(root, '/i/f'), load(root, '/g'),
                    load(root, '/a/T'), load(root, '/b')]);
            })
            .then(function (nodes) {
                i = nodes[0];
                iF = nodes[1];
                g = nodes[2];
                core.moveNode(nodes[3], nodes[4]);

                expect(core.getPointerPath(i, 'base')).to.equal('/b/T');
                expect(core.getPath(core.getBase(i))).to.equal('/b/T');
                // an inherited child follows its parent's (moved) base
                expect(core.getPath(core.getBase(iF))).to.equal('/b/T/f');
                expect(core.getAttribute(iF, 'name')).to.equal('f-name');
                // a node based on a node under the moved one
                expect(core.getPointerPath(g, 'base')).to.equal('/b/T/f');
                expect(core.getPath(core.getBase(g))).to.equal('/b/T/f');
                expect(core.getAttribute(g, 'name')).to.equal('f-name');
                return load(root, '/i');
            })
            .then(function (iAgain) {
                expect(core.getPath(core.getBase(iAgain))).to.equal('/b/T');
            });
    });

    it('re-binds the base of a node whose base itself moves', function () {
        var root, g;
        return Q.ninvoke(core, 'loadRoot', rootHash)
            .then(function (r) {
                root = r;
                return Q.all([load(root, '/g'), load(root, '/a/T/f'), load(root, '/b')]);
            })
            .then(function (nodes) {
                g = nodes[0];
                core.moveNode(nodes[1], nodes[2]);
                expect(core.getPointerPath(g, 'base')).to.equal('/b/f');
                expect(core.getPath(core.getBase(g))).to.equal('/b/f');
                expect(core.getAttribute(g, 'name')).to.equal('f-name');
            });
    });
});
