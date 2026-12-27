/*eslint-env node, mocha*/

/**
 * POST /api/projects/:ownerId/:projectName/notification
 */

var testFixture = require('../../../_globals.js');

describe('PROJECT NOTIFICATION REST API', function () {
    'use strict';

    var gmeConfig = testFixture.getGmeConfig(),
        logger = testFixture.logger.fork('notification.spec'),
        WebGME = testFixture.WebGME,
        expect = testFixture.expect,
        Q = testFixture.Q,
        superagent = testFixture.superagent,
        CONSTANTS = testFixture.requirejs('common/storage/constants'),
        guestAccount = gmeConfig.authentication.guestAccount,
        projectName = 'notification_project',
        projectId = testFixture.projectName2Id(projectName),
        url,
        server,
        gmeAuth,
        safeStorage,
        sockets = {},
        received = {};

    function connect(name, join) {
        return testFixture.openSocketIo(server, superagent.agent(), guestAccount, guestAccount)
            .then(function (result) {
                var data = {projectId: projectId, webgmeToken: result.webgmeToken};

                sockets[name] = result.socket;
                received[name] = [];
                result.socket.on(CONSTANTS.NOTIFICATION, function (notification) {
                    if (notification.type === CONSTANTS.PROJECT_NOTIFICATION) {
                        received[name].push(notification);
                    }
                });

                if (join === 'project') {
                    data.join = true;
                    return Q.ninvoke(result.socket, 'emit', 'watchProject', data);
                } else if (join) {
                    data.branchName = join;
                    return Q.ninvoke(result.socket, 'emit', 'openBranch', data);
                }
            });
    }

    function post(body) {
        return Q(superagent.post(url).send(body));
    }

    // Give the sockets time to receive what was sent.
    function settle() {
        return Q.delay(200);
    }

    before(function (done) {
        var gmeConfigWithAuth = testFixture.getGmeConfig();
        gmeConfigWithAuth.authentication.enable = true;
        gmeConfigWithAuth.authentication.allowGuests = true;

        testFixture.clearDBAndGetGMEAuth(gmeConfigWithAuth, [projectName])
            .then(function (gmeAuth_) {
                gmeAuth = gmeAuth_;
                safeStorage = testFixture.getMongoStorage(logger, gmeConfigWithAuth, gmeAuth);
                return safeStorage.openDatabase();
            })
            .then(function () {
                return testFixture.importProject(safeStorage, {
                    projectSeed: 'seeds/EmptyProject.webgmex',
                    projectName: projectName,
                    gmeConfig: gmeConfigWithAuth,
                    logger: logger
                });
            })
            .then(function (result) {
                return result.project.createBranch('dev', result.commitHash);
            })
            .then(function () {
                server = WebGME.standaloneServer(gmeConfigWithAuth);
                url = server.getUrl() + '/api/projects/' + guestAccount + '/' + projectName + '/notification';
                return Q.ninvoke(server, 'start');
            })
            .then(function () {
                return Q.allDone([
                    connect('master', 'master'),
                    connect('dev', 'dev'),
                    connect('watcher', 'project'),
                    connect('idle', null)
                ]);
            })
            .nodeify(done);
    });

    after(function (done) {
        Object.keys(sockets).forEach(function (name) {
            sockets[name].disconnect();
        });

        Q.ninvoke(server, 'stop')
            .then(function () {
                return Q.allDone([gmeAuth.unload(), safeStorage.closeDatabase()]);
            })
            .nodeify(done);
    });

    beforeEach(function () {
        Object.keys(received).forEach(function (name) {
            received[name] = [];
        });
    });

    it('should send to every branch of the project and to its watchers, once each', function (done) {
        post({message: 'all rules hold', severity: 'success'})
            .then(function (res) {
                expect(res.status).to.equal(204);
                return settle();
            })
            .then(function () {
                expect(received.master.length).to.equal(1);
                expect(received.dev.length).to.equal(1);
                expect(received.watcher.length).to.equal(1);
                expect(received.idle.length).to.equal(0);
                expect(received.master[0]).to.deep.equal({
                    type: CONSTANTS.PROJECT_NOTIFICATION,
                    projectId: projectId,
                    userId: guestAccount,
                    notification: {severity: 'success', message: 'all rules hold'}
                });
            })
            .nodeify(done);
    });

    it('should send only to the given branch', function (done) {
        post({message: 'checked', branchName: 'dev'})
            .then(function (res) {
                expect(res.status).to.equal(204);
                return settle();
            })
            .then(function () {
                expect(received.dev.length).to.equal(1);
                expect(received.dev[0].branchName).to.equal('dev');
                expect(received.dev[0].notification.severity).to.equal('info');
                expect(received.master.length).to.equal(0);
                expect(received.watcher.length).to.equal(0);
            })
            .nodeify(done);
    });

    it('should refuse a missing, empty or too long message', function (done) {
        Q.allDone([post({}), post({message: ''}), post({message: new Array(2002).join('x')}), post({message: 5})]
            .map(function (request) {
                return request.then(function () {
                    throw new Error('should have failed');
                }, function (err) {
                    expect(err.status).to.equal(400);
                });
            }))
            .nodeify(done);
    });

    it('should refuse an unknown severity or a bad branchName', function (done) {
        Q.allDone([post({message: 'x', severity: 'loud'}), post({message: 'x', branchName: ''}),
            post({message: 'x', branchName: 3})]
            .map(function (request) {
                return request.then(function () {
                    throw new Error('should have failed');
                }, function (err) {
                    expect(err.status).to.equal(400);
                });
            }))
            .then(settle)
            .then(function () {
                expect(received.master.length).to.equal(0);
            })
            .nodeify(done);
    });

    it('should pass a link on', function (done) {
        post({message: 'Commit 1234567: evidence is ready', url: '/evidence/?project=x'})
            .then(function (res) {
                expect(res.status).to.equal(204);
                return settle();
            })
            .then(function () {
                expect(received.master[0].notification).to.deep.equal({
                    severity: 'info', message: 'Commit 1234567: evidence is ready', url: '/evidence/?project=x'
                });
            })
            .nodeify(done);
    });

    it('should refuse a link that is not http(s) or a path on the server', function (done) {
        Q.allDone(['javascript:alert(1)', 'data:text/html,x', '//elsewhere.org/x', 'evidence', 7]
            .map(function (url) {
                return post({message: 'x', url: url}).then(function () {
                    throw new Error('should have failed: ' + url);
                }, function (err) {
                    expect(err.status).to.equal(400);
                });
            }))
            .nodeify(done);
    });

    it('should 403 for a project the user cannot read', function (done) {
        Q(superagent.post(server.getUrl() + '/api/projects/' + guestAccount + '/unknown/notification')
            .send({message: 'x'}))
            .then(function () {
                throw new Error('should have failed');
            }, function (err) {
                expect(err.status).to.equal(403);
            })
            .nodeify(done);
    });
});
