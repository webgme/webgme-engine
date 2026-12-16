/*eslint-env node, mocha*/
/**
 * The core ages node objects nobody touched for a while (CONSTANTS.MAX_TICKS,
 * MAX_AGE) and detaches them. A caller may still hold such an object while the
 * same path is loaded again as another object and changed through it. The list
 * of children cached on an object must not outlive that.
 */
var testFixture = require('../../_globals.js');

describe('core node aging', function () {
    'use strict';
    var gmeConfig = testFixture.getGmeConfig(),
        logger = testFixture.logger.fork('core.aging'),
        Q = testFixture.Q,
        expect = testFixture.expect,
        Core = testFixture.requirejs('common/core/core'),
        CONSTANTS = testFixture.requirejs('common/core/constants'),
        projectName = 'coreAgingTest',
        projectId = testFixture.projectName2Id(projectName),
        storage,
        project,
        core,
        gmeAuth,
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
                project = dbProject;
                core = new Core(project, {globConf: gmeConfig, logger: logger.fork('core')});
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
        CONSTANTS.MAX_TICKS = 1;
    });

    afterEach(function () {
        CONSTANTS.MAX_TICKS = savedTicks;
    });

    // Touches only `busy`, so every other node ages out.
    function ageOthers(busy) {
        for (var i = 0; i < 2 * CONSTANTS.MAX_AGE + 2; i += 1) {
            core.createNode({parent: busy, relid: 'b' + Math.random().toString(36).slice(2, 8)});
        }
    }

    it('an aged object lists the children created through the path loaded again', function (done) {
        var root = core.createNode(),
            busy = core.createNode({parent: root, relid: 'busy'}),
            holder = core.createNode({parent: root, relid: 'h'}),
            held = core.createNode({parent: holder, relid: 'x'}),
            path = core.getPath(held);

        expect(core.getChildrenRelids(held)).to.deep.equal([]);
        ageOthers(busy);
        expect(held.children).to.equal(null); // detached

        Q.ninvoke(core, 'loadByPath', root, path)
            .then(function (again) {
                expect(again).to.not.equal(held);
                core.createNode({parent: again, relid: 'c'});
                // The held object stands for the same path: it sees the new child.
                expect(core.getChildrenRelids(held)).to.deep.equal(['c']);

                // Both objects age out; the held one is attached again.
                ageOthers(busy);
                expect(core.getChildrenRelids(held)).to.deep.equal(['c']);
                return Q.ninvoke(core, 'loadChildren', held);
            })
            .then(function (children) {
                expect(children.map(core.getRelid)).to.deep.equal(['c']);
            })
            .nodeify(done);
    });

    it('a pointer set from an aged object is stored relative to the common ancestor', function (done) {
        var root = core.createNode(),
            busy = core.createNode({parent: root, relid: 'busy'}),
            owner = core.createNode({parent: root, relid: 'o'}),
            held = core.createNode({parent: owner, relid: 'x'}),
            target = core.createNode({parent: owner, relid: 'y'});

        ageOthers(busy);
        Q.all([
            Q.ninvoke(core, 'loadByPath', root, '/o/x'),
            Q.ninvoke(core, 'loadByPath', root, '/o/y')
        ])
            .then(function (again) {
                expect(again[0]).to.not.equal(held);
                core.setPointer(held, 'ref', target); // both objects are aged
                core.addMember(held, 'set', target);
                expect(core.getPointerPath(again[0], 'ref')).to.equal('/o/y');
                expect(core.getMemberPaths(again[0], 'set')).to.deep.equal(['/o/y']);
            })
            .nodeify(done);
    });

    it('creating a child through an aged object resets the list of the attached one', function (done) {
        var root = core.createNode(),
            busy = core.createNode({parent: root, relid: 'busy'}),
            holder = core.createNode({parent: root, relid: 'h'}),
            held = core.createNode({parent: holder, relid: 'x'}),
            path = core.getPath(held);

        ageOthers(busy);
        Q.ninvoke(core, 'loadByPath', root, path)
            .then(function (again) {
                expect(core.getChildrenRelids(again)).to.deep.equal([]);
                core.createNode({parent: held, relid: 'c'}); // through the aged object
                expect(core.getChildrenRelids(again)).to.deep.equal(['c']);
            })
            .nodeify(done);
    });
});
