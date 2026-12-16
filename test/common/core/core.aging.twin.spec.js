/*eslint-env node, mocha*/
/**
 * A node detached by aging is attached again by normalize, or replaced by the object
 * now at its path. That object may still wait on storage for the data the detached one
 * holds, with no base yet: reading through a node held from before must not fail then.
 */
var testFixture = require('../../_globals.js');

describe('core node aging, path loading again', function () {
    'use strict';
    var gmeConfig = testFixture.getGmeConfig(),
        logger = testFixture.logger.fork('core.aging.twin'),
        Q = testFixture.Q,
        expect = testFixture.expect,
        Core = testFixture.requirejs('common/core/core'),
        CONSTANTS = testFixture.requirejs('common/core/constants'),
        projectName = 'coreAgingTwinTest',
        projectId = testFixture.projectName2Id(projectName),
        storage,
        project,
        core,
        gmeAuth,
        rootHash,
        savedTicks;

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
                var root, fco, a, persisted;
                project = dbProject;
                core = new Core(project, {globConf: gmeConfig, logger: logger.fork('core')});
                root = core.createNode();
                fco = core.createNode({parent: root, base: null, relid: 'F'});
                a = core.createNode({parent: root, base: fco, relid: 'A'});
                core.setAttribute(a, 'name', 'A');
                core.createNode({parent: root, base: a, relid: 'X'});
                core.createNode({parent: root, base: fco, relid: 'busy'});
                persisted = core.persist(root);
                rootHash = persisted.rootHash;
                return Q.ninvoke(project, 'makeCommit', null, [], rootHash, persisted.objects, 'aging');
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

    it('reads through a held instance while its base path is being loaded again', function (done) {
        var root, x;
        Q.ninvoke(core, 'loadRoot', rootHash)
            .then(function (root_) {
                root = root_;
                return Q.all([
                    Q.ninvoke(core, 'loadByPath', root, '/X'),
                    Q.ninvoke(core, 'loadByPath', root, '/busy')
                ]);
            })
            .then(function (nodes) {
                var busy = nodes[1],
                    pending,
                    i;
                x = nodes[0];
                expect(core.getAttribute(x, 'name')).to.equal('A');

                // Touch only `busy`: the base /A ages out and is detached.
                CONSTANTS.MAX_TICKS = 1;
                for (i = 0; i < 2 * CONSTANTS.MAX_AGE + 2; i += 1) {
                    core.createNode({parent: busy, base: null, relid: 'c' + i});
                }

                // /A is loaded again: its new object waits on storage. (getChild puts that
                // object in place synchronously, as loadChild does before it reads storage.)
                pending = Q.ninvoke(core, 'loadByPath', root, '/A');
                core.getChild(root, 'A');
                expect(core.getAttribute(x, 'name')).to.equal('A');
                expect(core.getPath(core.getBase(x))).to.equal('/A');
                return pending;
            })
            .then(function (a) {
                expect(core.getAttribute(a, 'name')).to.equal('A');
                expect(core.getAttribute(x, 'name')).to.equal('A');
            })
            .nodeify(done);
    });
});
