/*globals define*/
/*eslint-env node, browser*/

/**
 * @author mmaroti / https://github.com/mmaroti
 */

define([
    'common/core/CoreAssert',
    'common/core/tasync',
    'common/core/constants',
    'common/core/CoreIllegalOperationError'
], function (ASSERT, TASYNC, CONSTANTS, CoreIllegalOperationError) {
    'use strict';

    var CoreType = function (innerCore, options) {
        ASSERT(typeof options === 'object');
        ASSERT(typeof options.globConf === 'object');
        ASSERT(typeof options.logger !== 'undefined');

        var logger = options.logger,
            self = this,
            key;

        for (key in innerCore) {
            this[key] = innerCore[key];
        }

        // //isPointerName should be removed from API at this level
        // delete self.isPointerName;

        logger.debug('initialized CoreType');

        //<editor-fold=Helper Functions>
        function test(text, cond) {
            if (!cond) {
                throw new Error(text);
            }
        }

        function isFalseNode(node) {
            //TODO this hack should be removed, but now it seems just fine :)
            return innerCore.getPointerPath(node, CONSTANTS.BASE_POINTER) === undefined;
        }

        function loadRoot2(node) {
            ASSERT(node.base === undefined || node.base === null);
            //kecso - TODO it should be undefined, but maybe because of the cache it can be null

            node.base = null;
            return node;
        }

        function loadBase2(node, target) {
            if (node.base !== null && typeof node.base === 'object' &&
                (innerCore.getPath(node.base) === innerCore.getPath(target))) {
                //TODO somehow the object already loaded properly and we do no know about it!!!
                return node;
            } else {
                ASSERT(node.base === undefined || node.base === null); //kecso

                if (target === null) {
                    // At this point the base node should be a valid node
                    logger.warn('node [' + innerCore.getPath(node) +
                        '] removed due to missing base in inheritance chain');
                    innerCore.deleteNode(node);
                    //core.persist(core.getRoot(node));
                    return null;
                }

                node.base = target;

                if (!target) {
                    logger.error('No target in loadBase2', target);
                }

                return node;
            }
        }

        function loadBase(node) {
            var path = innerCore.getPath(node);
            ASSERT(node === null || node.base === undefined || typeof node.base === 'object');

            if (node.base === undefined) {
                if (self.isEmpty(node)) {
                    //empty nodes do not have a base
                    node.base = null;
                    return node;
                } else if (isFalseNode(node)) {
                    innerCore.deleteNode(node);
                    //core.persist(core.getRoot(node));
                    //TODO a notification should be generated towards the user
                    logger.warn('node [' + path + '] removed due to missing base');

                    //TODO check if some identification can be passed
                    return null;
                } else {
                    var basePath = innerCore.getPointerPath(node, CONSTANTS.BASE_POINTER);
                    ASSERT(basePath !== undefined);
                    if (basePath === null) {
                        node.base = null;
                        return node;
                    } else if (self.isContainerPath(basePath, path)) {
                        //contained base error
                        logger.error('node [' + path + '] contains its own base!');
                        innerCore.deleteNode(node);
                        //core.persist(core.getRoot(node));
                        return null;
                    } else {
                        return TASYNC.call(loadBase2, node, self.loadByPath(self.getRoot(node), basePath));
                    }
                }
            } else {
                //TODO can the base change at this point???
                return node;
            }
        }

        function loadChild(node, relid) {
            var child = null,
                base = self.getBase(node),
                basechild = null;
            if (base) {
                //the parent is inherited
                if (self.getChildrenRelids(base, true)[relid]) {
                    //inherited child
                    if (innerCore.getChildrenRelids(node).indexOf(relid) !== -1) {
                        //but it is overwritten so we should load it
                        child = innerCore.loadChild(node, relid);
                    }
                    basechild = self.loadChild(base, relid);
                    return TASYNC.call(function (b, c, n, r) {
                        if (c) {
                            child = c;
                            child.base = b;
                            return child;
                        } else {
                            child = innerCore.getChild(n, r);
                            self.setHashed(child, true, true);
                            child.base = b;

                            return child;
                        }
                    }, basechild, child, node, relid);
                }
            }
            //normal child - as every node should have a base, it is normally mean a direct child of the ROOT
            if (self.getChildrenRelids(node, true)[relid] !== true) {
                return null;
            }

            return TASYNC.call(loadBase, innerCore.loadChild(node, relid));
        }

        function loadDescendantByPath(node, pathArray, index) {
            if (node === null || index === pathArray.length) {
                return node;
            }

            var child = self.loadChild(node, pathArray[index]);
            return TASYNC.call(loadDescendantByPath, child, pathArray, index + 1);
        }

        function isInheritedChild(node) {
            var parent = self.getParent(node),
                base = self.getBase(node),
                parentBase = parent ? self.getBase(parent) : null,
                baseParent = base ? self.getParent(base) : null;

            if (baseParent && parentBase && self.getPath(baseParent) === self.getPath(parentBase)) {
                return true;
            }
            return false;
        }

        function getInstanceRoot(node) {

            while (isInheritedChild(node)) {
                node = self.getParent(node);
            }

            return node;
        }

        /**
         * This function collects the inherited collection names.
         * Although there is no collection inheritance, we know that if a model is instantiated its internal structure
         * is not duplicated or no new data will be created. This means that in a sense, to keep the prototypical
         * inheritance correct, we need to build the internal relations on the fly. This means that whenever the user
         * has a question about the inverse relations of an internal part of the instance, we have to check the
         * prototype for such 'internal' relations and provide them - like in case of inherited attributes.
         * The function goes up on the inheritance chain of the questioned node.
         * At every step, it searches the root of instantiation (the node that is the instance) and collect inverse
         * relation names that exist in the prototype structure and has purely internal endpoints.
         *
         * @param node - the node in question
         * @returns {Array} - the list of names of relations that has the node as target
         */
        function getInheritedCollectionNames(node) {
            var names = [],
                startNode = node,
                actualNode = node,
                endNode,
                inverseOverlays,
                name,
                target;

            while (startNode) {
                actualNode = self.getBase(startNode);
                endNode = self.getBase(getInstanceRoot(startNode));
                target = '';
                if (actualNode && endNode) {
                    while (actualNode && actualNode !== self.getParent(endNode)) {
                        inverseOverlays = innerCore.getInverseOverlayOfNode(actualNode);
                        if (inverseOverlays[target]) {
                            for (name in inverseOverlays[target]) {
                                if (names.indexOf(name) === -1) {
                                    names.push(name);
                                }
                            }
                        }
                        target = CONSTANTS.PATH_SEP + self.getRelid(actualNode) + target;
                        actualNode = self.getParent(actualNode);
                    }
                }
                startNode = self.getBase(startNode);
            }

            return names;
        }

        /**
         * This function gathers the paths of the nodes that are pointing to the questioned node. The set of relations
         * that are checked is the 'inherited' inverse relations.
         *
         * The method of this function is identical to getInheritedCollectionNames, except this function collects the
         * sources of the given relations and not just the name of all such relation. To return a correct path (as
         * the data exists in some bases of the actual nodes) the function always convert it back to the place of
         * inquiry.
         * @param node - the node in question
         * @param name - name of the relation that we are interested in
         * @returns {Array} - list of paths of sources of inherited relations by the given name
         */
        function getInheritedCollectionPaths(node, name) {
            var paths = [],
                startNode = node,
                actualNode = node,
                endNode,
                prefixNode,
                i,
                inverseOverlays,
                target;

            while (startNode) {
                actualNode = self.getBase(startNode);
                endNode = self.getBase(getInstanceRoot(startNode));
                target = '';
                if (actualNode && endNode) {
                    prefixNode = node;
                    while (actualNode && actualNode !== self.getParent(endNode)) {
                        inverseOverlays = innerCore.getInverseOverlayOfNode(actualNode);
                        if (inverseOverlays[target] && inverseOverlays[target][name]) {
                            for (i = 0; i < inverseOverlays[target][name].length; i += 1) {
                                paths.push(self.joinPaths(self.getPath(prefixNode), inverseOverlays[target][name][i]));
                            }
                        }
                        target = CONSTANTS.PATH_SEP + self.getRelid(actualNode) + target;
                        actualNode = self.getParent(actualNode);
                        prefixNode = self.getParent(prefixNode);
                    }
                }
                startNode = self.getBase(startNode);
            }

            return paths;
        }

        function isValidNodeThrow(node) {
            test('corerel', innerCore.isValidNode(node));
            test('base', typeof node.base === 'object');
        }

        // function getProperty(node, name) {
        //     var property;
        //     while (property === undefined && node !== null) {
        //         property = innerCore.getProperty(node, name);
        //         node = self.getBase(node);
        //     }
        //     return property;
        // }

        function isBase(node, compareNode) {
            while (compareNode) {
                if (compareNode === node) {
                    return true;
                }

                compareNode = self.getBase(compareNode);
            }

            return false;
        }

        function isParent(node, compareNode) {
            while (compareNode) {
                if (compareNode === node) {
                    return true;
                }

                compareNode = self.getParent(compareNode);
            }

            return false;
        }

        function isParentOrBaseRec(node, compareNode, visited, traverseContainment) {
            var comparePath = self.getPath(compareNode);

            if (traverseContainment) {
                if (visited.containment[comparePath]) {
                    //console.log('breaking recursion', traverseContainment, basePath);
                    return false;
                }

                visited.containment[comparePath] = true;
                compareNode = self.getParent(compareNode);
            } else {
                if (visited.inheritance[comparePath]) {
                    //console.log('breaking recursion', traverseContainment, basePath);
                    return false;
                }

                visited.inheritance[comparePath] = true;
                compareNode = self.getBase(compareNode);
            }

            while (compareNode) {
                //console.log('comparing with node', traverseContainment, basePath);
                if (node === compareNode || isParentOrBaseRec(node, compareNode, visited, !traverseContainment)) {
                    //console.log('Found one!');
                    return true;
                }

                if (traverseContainment) {
                    compareNode = self.getParent(compareNode);
                } else {
                    compareNode = self.getBase(compareNode);
                }
            }

            return false;
        }

        function getBaseAncestor(node, otherNode) {
            var bases = [],
                base;

            base = node;
            while (base) {
                bases.push(base);
                base = self.getBase(base);
            }

            base = otherNode;
            while (base) {
                if (bases.indexOf(base) > -1) {
                    return base;
                }

                base = self.getBase(base);
            }

            return null;
        }

        function childHasSameOrigin(node, otherNode, childRelid) {
            var ancestor = getBaseAncestor(node, otherNode),
                result = false;

            if (ancestor) {
                result = Object.hasOwn(self.getChildrenRelids(ancestor, true), childRelid);
            }

            return result;
        }

        function processNewRelidLength(node, newMinLength) {
            var currMinLength;

            if (newMinLength > CONSTANTS.MAXIMUM_STARTING_RELID_LENGTH + 1) {
                logger.debug('Minimum relid length surpassed threshold, not propagating at all', newMinLength);
                return;
            } else if (newMinLength > CONSTANTS.MAXIMUM_STARTING_RELID_LENGTH) {
                newMinLength = CONSTANTS.MAXIMUM_STARTING_RELID_LENGTH;
                logger.debug('Minimum relid length reached threshold, only propagating threshold', newMinLength);
            }

            node = node.base;
            while (node) {
                currMinLength = innerCore.getProperty(node, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY) || 0;
                if (currMinLength >= newMinLength) {
                    return;
                }

                // TODO: Check for library element here??
                innerCore.setProperty(node, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY, newMinLength);
                node = node.base;
            }
        }

        function collectInheritanceInternalRelations(sourceRoot, targetRoot) {
            var sourceBases = [],
                sourceBaseInfo = [],
                node, originalNode, nodePath, relPath, originalRelPath,
                targetBase = null,
                targetRelPath = '',
                relationsToCheck, i, index,
                originalSourcePath = self.getPath(sourceRoot),
                originalTargetPath = self.getPath(targetRoot),
                relations = [];

            node = sourceRoot;
            relPath = '';
            originalNode = sourceRoot;
            originalRelPath = '';
            while (node) {
                while (innerCore.getPointerPath(node, CONSTANTS.BASE_POINTER) === undefined) {
                    relPath = CONSTANTS.PATH_SEP + innerCore.getRelid(node);
                    originalSourcePath = self.getParentPath(originalSourcePath);
                    originalRelPath = CONSTANTS.PATH_SEP + self.getRelid(originalNode) + originalRelPath;
                    originalNode = self.getParent(originalNode);

                    node = innerCore.getParent(node);
                }
                sourceBases.push(node);
                sourceBaseInfo.push({
                    originalPath: originalSourcePath,
                    relPath: relPath,
                    originalRelPath: originalRelPath
                });
                node = self.getBase(node);
            }

            node = targetRoot;
            originalNode = targetRoot;
            originalRelPath = '';
            // while (node && targetBase === null) {
            //     while (innerCore.getPointerPath(node, CONSTANTS.BASE_POINTER) === undefined) {
            //         targetRelPath = CONSTANTS.PATH_SEP + innerCore.getRelid(node);
            //         originalTargetPath = self.getParentPath(originalTargetPath);
            //         originalRelPath = CONSTANTS.PATH_SEP + self.getRelid(originalNode) + originalRelPath;
            //         originalNode = self.getParent(originalNode);
            //         node = innerCore.getParent(node);
            //     }
            //     if (sourceBases.indexOf(node) !== -1) {
            //         targetBase = node;
            //     }
            //     node = self.getBase(node);
            // }
            while (innerCore.getPointerPath(node, CONSTANTS.BASE_POINTER) === undefined) {
                targetRelPath = CONSTANTS.PATH_SEP + innerCore.getRelid(node);
                originalTargetPath = self.getParentPath(originalTargetPath);
                originalRelPath = CONSTANTS.PATH_SEP + self.getRelid(originalNode) + originalRelPath;
                originalNode = self.getParent(originalNode);
                node = innerCore.getParent(node);
            }
            if (sourceBases.indexOf(node) !== -1) {
                targetBase = node;
            }

            if (targetBase === null) {
                return relations;
            }

            // We know that there is a common base/container that can hold inherited information...
            node = targetBase;
            index = sourceBases.indexOf(node);

            while (node) {
                relationsToCheck = innerCore.gatherRelationsOfSubtree(node,
                    sourceBaseInfo[index].relPath, targetRelPath);
                nodePath = self.getPath(node);
                for (i = 0; i < relationsToCheck.length; i += 1) {
                    relationsToCheck[i].source =
                        relationsToCheck[i].source.replace(
                            nodePath + sourceBaseInfo[index].relPath,
                            sourceBaseInfo[index].originalPath + sourceBaseInfo[index].originalRelPath);
                    relationsToCheck[i].sourceBase =
                        relationsToCheck[i].sourceBase.replace(
                            nodePath + sourceBaseInfo[index].relPath,
                            sourceBaseInfo[index].originalPath + sourceBaseInfo[index].originalRelPath);
                    relationsToCheck[i].target =
                        relationsToCheck[i].target.replace(
                            nodePath + targetRelPath,
                            originalTargetPath + originalRelPath);
                    relationsToCheck[i].targetBase =
                        relationsToCheck[i].targetBase.replace(
                            nodePath + targetRelPath,
                            originalTargetPath + originalRelPath);
                }
                relations = relationsToCheck.concat(relations);
                node = self.getBase(node);
            }

            return relations;
        }

        function getPointerPathFromRec(node, source, name) {
            var path, instanceRootPath, instanceRootBasePath, commonPathInfo;
            if (node === null) {
                return undefined;
            }

            path = innerCore.getPointerPathFrom(node, source, name);

            if (path !== undefined) {
                return path;
            }

            path = getPointerPathFromRec(self.getBase(node), source, name);

            if (typeof path !== 'string') {
                return path;
            }

            instanceRootPath = self.getPath(getInstanceRoot(node));
            instanceRootBasePath = self.getPath(self.getBase(getInstanceRoot(node)));

            commonPathInfo = self.getCommonPathPrefixData(instanceRootBasePath, path);

            if (commonPathInfo.common === instanceRootBasePath) {
                return instanceRootPath + commonPathInfo.second;
            }

            return path;
        }

        //</editor-fold>

        //<editor-fold=Modified Methods>
        this.isValidNode = function (node) {
            try {
                isValidNodeThrow(node);
                return true;
            } catch (error) {
                logger.error(error.message, {stack: error.stack, node: node});
                return false;
            }
        };

        this.loadRoot = function (hash) {
            return TASYNC.call(loadRoot2, innerCore.loadRoot(hash));
        };

        this.loadChild = function (node, relid) {
            return TASYNC.call(function (child) {
                if (child && self.isInheritanceContainmentCollision(child, self.getParent(child))) {
                    logger.error('node[' + self.getPath(child) +
                        '] was deleted due to inheritance-containment collision');
                    self.deleteNode(child);
                    //core.persist(core.getRoot(child));
                    return null;
                } else {
                    return child;
                }
            }, loadChild(node, relid));
        };

        this.loadByPath = function (node, path) {
            ASSERT(self.isValidNode(node));
            ASSERT(path === '' || path.charAt(0) === CONSTANTS.PATH_SEP);
            path = path.split(CONSTANTS.PATH_SEP);
            return loadDescendantByPath(node, path, 1);
        };

        this.loadPointer = function (node, name) {
            //TODO the pointer loading is totally based upon the loadByPath...
            var pointerPath = self.getPointerPath(node, name),
                root = self.getRoot(node);

            if (pointerPath === undefined) {
                return undefined;
            }
            if (pointerPath === null) {
                return null;
            }
            return TASYNC.call(function () {
                return self.loadByPath(root, pointerPath);
            }, self.loadPaths(self.getHash(root), [pointerPath]));
        };

        this.getChild = function (node, relid) {
            ASSERT(self.isValidNode(node) && (node.base === undefined || typeof node.base === 'object'));
            var child = innerCore.getChild(node, relid);
            if (node.base !== null && node.base !== undefined) {
                if (child.base === null || child.base === undefined) {
                    child.base = self.getChild(node.base, relid);
                }
            } else {
                child.base = null;
            }
            return child;
        };

        this.getChildrenRelids = function (node, asObject) {
            ASSERT(self.isValidNode(node));
            var base = node,
                relids,
                i;

            function basesHaveSameRelids() {
                var b = node,
                    cnt = 0,
                    len = node.allChildrenRelids.bases.length;

                while (b) {
                    // Through innerCore: the cached list of the attached object, not of an aged one.
                    if (cnt === len || innerCore.getChildrenRelids(b) !== node.allChildrenRelids.bases[cnt]) {
                        return false;
                    }

                    b = b.base;
                    cnt += 1;
                }

                return true;
            }

            if (!node.allChildrenRelids || basesHaveSameRelids() === false) {
                // If there is no cache or the childrenRelids caches are outdated,
                // rebuild the cache.
                node.allChildrenRelids = {
                    cached: {},
                    bases: []
                };

                while (base) {
                    relids = innerCore.getChildrenRelids(base);
                    node.allChildrenRelids.bases.push(relids);

                    for (i = 0; i < relids.length; i += 1) {
                        node.allChildrenRelids.cached[relids[i]] = true;
                    }

                    base = base.base;
                }
            }

            return asObject ? node.allChildrenRelids.cached : Object.keys(node.allChildrenRelids.cached);
        };

        this.loadChildren = function (node) {
            ASSERT(self.isValidNode(node));
            var relids = self.getChildrenRelids(node);
            var children = [];
            for (var i = 0; i < relids.length; i++) {
                children[i] = self.loadChild(node, relids[i]);
            }
            return TASYNC.call(function (n) {
                var newn = [];
                for (var i = 0; i < n.length; i++) {
                    if (n[i] !== null) {
                        newn.push(n[i]);
                    }
                }
                return newn;
            }, TASYNC.lift(children));
        };

        this.setPointer = function (node, name, target) {
            innerCore.setPointer(node, name, target);

            if (isInheritedChild(node)) {
                self.setProperty(node, CONSTANTS.INHERITED_CHILD_HAS_OWN_RELATION_PROPERTY, true);
                // #1232

                self.processRelidReservation(self.getParent(node), self.getRelid(node));
            }

            if (isInheritedChild(target)) {
                self.setProperty(target, CONSTANTS.INHERITED_CHILD_HAS_OWN_RELATION_PROPERTY, true);
                // #1232
                self.processRelidReservation(self.getParent(target), self.getRelid(target));
            }
        };

        this.getCollectionNames = function (node) {
            ASSERT(self.isValidNode(node));
            var ownNames = innerCore.getCollectionNames(node),
                inhNames = getInheritedCollectionNames(node),
                i;
            for (i = 0; i < ownNames.length; i++) {
                if (inhNames.indexOf(ownNames[i]) < 0) {
                    inhNames.push(ownNames[i]);
                }
            }

            return inhNames;
        };

        this.getCollectionPaths = function (node, name) {
            ASSERT(self.isValidNode(node) && name);
            var ownPaths = innerCore.getCollectionPaths(node, name),
                inhPaths = getInheritedCollectionPaths(node, name);

            inhPaths = inhPaths.concat(ownPaths);

            return inhPaths;
        };

        this.loadCollection = function (node, name) {
            var root = self.getRoot(node),
                paths = self.getCollectionPaths(node, name),
                nodes = [],
                i,
                rootHash = self.getHash(root);

            return TASYNC.call(function () {
                for (i = 0; i < paths.length; i += 1) {
                    nodes[i] = self.loadByPath(root, paths[i]);
                }
                return TASYNC.lift(nodes);
            }, self.loadPaths(rootHash, paths));
        };

        this.createChild = function (parent, relidLength) {
            var node = innerCore.createChild(parent, self.getChildrenRelids(parent, true), relidLength);

            this.processRelidReservation(parent, this.getRelid(node));

            return self.getChild(parent, this.getRelid(node));
        };

        this.createNode = function (parameters, relidLength) {
            parameters = parameters || {};
            var base = parameters.base || null,
                parent = parameters.parent,
                node,
                takenRelids;

            ASSERT(!parent || self.isValidNode(parent));
            ASSERT(!base || self.isValidNode(base));

            if (self.isValidNewChild(parent, base) === false) {
                throw new CoreIllegalOperationError('Not allowed to create node that would cause loop in the ' +
                    'combined containment inheritance graph.');
            }


            if (parent) {
                takenRelids = self.getChildrenRelids(parent, true);
                relidLength = relidLength || innerCore.getProperty(parent, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY);
            }

            node = innerCore.createNode(parameters, takenRelids, relidLength);
            node.base = base;
            innerCore.setPointer(node, CONSTANTS.BASE_POINTER, base);

            if (parent) {
                this.processRelidReservation(parent, this.getRelid(node));

                // Addition to #1232
                if (isInheritedChild(parent)) {
                    self.processRelidReservation(self.getParent(parent), self.getRelid(parent));
                }
            }

            return node;
        };

        this.isValidNewChild = function (parentNode, baseNode) {
            ASSERT(!parentNode || self.isValidNode(parentNode));
            ASSERT(!baseNode || self.isValidNode(baseNode));
            // When we look for a loop, we see relationship parent and instance as edges
            // The intended new node would make a path base->parent, if the node would cause a loop,
            // then there should already be a path parent->base

            if (!parentNode || !baseNode) {
                return true;
            }

            while (parentNode) {
                if (self.isInstanceOf(baseNode, parentNode)) {
                    return false;
                }
                parentNode = self.getParent(parentNode);
            }

            return true;
        };

        this.isValidNewParent = function (node, parent) {
            ASSERT(self.isValidNode(node) && self.isValidNode(parent));
            var visited = {
                    containment: {},
                    inheritance: {}
                },
                result = true;

            if (isBase(parent, node)) {
                result = false;
            } else if (isParentOrBaseRec(node, parent, visited, true)) {
                result = false;
            } else if (isParentOrBaseRec(node, parent, visited, false)) {
                result = false;
            }

            return result;
        };

        /**
         * After a move, a loaded node whose base is the moved node (the old, detached object)
         * or a node under it would keep that object as its base, although its base pointer
         * (rewritten by corerel.moveNode) names the new place. Re-bind those bases to the
         * attached objects, parents before children: an inherited child's base is its
         * parent base's child, any other node's base is the node at its base pointer.
         * Only data already loaded is used; a base that cannot be reached so is left as it is.
         */
        function loadedDataUnder(top) {
            var data = new Map(),
                stack = [top],
                n,
                relid;
            while (stack.length > 0) {
                n = stack.pop();
                data.set(n, n.data);
                for (relid in n.children) {
                    if (n.children[relid]) {
                        stack.push(n.children[relid]);
                    }
                }
            }
            return data;
        }

        function rebindBasesUnder(root, movedFrom, movedTo, dataBefore) {
            var stack = [root],
                n,
                fresh,
                relid;

            function isUnderMovedFrom(obj) {
                while (obj) {
                    if (obj === movedFrom) {
                        return true;
                    }
                    obj = obj.parent;
                }
                return false;
            }

            // Relids from `top` down to `obj`, or null if `obj` is not under `top`.
            function relidsBelow(obj, top) {
                var relids = [];
                while (obj && obj !== top) {
                    relids.unshift(innerCore.getRelid(obj));
                    obj = obj.parent;
                }
                return obj === top ? relids.join(CONSTANTS.PATH_SEP) : null;
            }

            // `hint`: the stale object that stood for this node. A move does not change content:
            // a child at the same place under the moved node as the hint under the old one, whose
            // data is not loaded yet (only its hash), takes over the data the hint had loaded
            // before the move (same hash; the move empties the old objects).
            function attachedChild(p, r, hint) {
                var c = innerCore.getChild(p, r),
                    at;
                if (typeof c.data === 'string' && hint && dataBefore.has(hint)) {
                    at = relidsBelow(hint, movedFrom);
                    if (at !== null && at === relidsBelow(c, movedTo) &&
                        typeof dataBefore.get(hint) === 'object' && dataBefore.get(hint) !== null &&
                        dataBefore.get(hint)[innerCore.ID_NAME] === c.data) {
                        c.data = dataBefore.get(hint);
                    }
                }
                if (c.data === null || typeof c.data !== 'object') {
                    return null;
                }
                if (c.base === undefined) {
                    c.base = baseOf(c);
                    if (c.base === undefined) {
                        return null;
                    }
                }
                return c;
            }

            function attachedAt(path, hint) {
                var relids = path.split(CONSTANTS.PATH_SEP),
                    cur = root,
                    i;
                for (i = 1; i < relids.length && cur; i += 1) {
                    cur = attachedChild(cur, relids[i], i === relids.length - 1 ? hint : null);
                }
                return cur || undefined;
            }

            function baseOf(obj, hint) {
                var p = obj.parent,
                    r = innerCore.getRelid(obj),
                    path;
                if (p && p.base && self.getChildrenRelids(p.base, true)[r]) {
                    return attachedChild(p.base, r, hint) || undefined;
                }
                path = innerCore.getPointerPath(obj, CONSTANTS.BASE_POINTER);
                if (path === undefined || path === null) {
                    return path === null ? null : undefined;
                }
                return attachedAt(path, hint);
            }

            while (stack.length > 0) {
                n = stack.pop();
                if (n.base && isUnderMovedFrom(n.base)) {
                    fresh = baseOf(n, n.base);
                    if (fresh !== undefined) {
                        n.base = fresh;
                    }
                }
                for (relid in n.children) {
                    if (n.children[relid]) {
                        stack.push(n.children[relid]);
                    }
                }
            }
        }

        this.moveNode = function (node, parent, relidLength, newRelid) {
            var minRelidLength = innerCore.getProperty(parent, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY),
                takenRelids = self.getChildrenRelids(parent, true),
                currRelid = this.getRelid(node),
                base = node.base,
                dataBefore,
                moved;

            if (self.isValidNewParent(node, parent) === false) {
                throw new CoreIllegalOperationError('New parent would create loop in containment/inheritance tree.');
            }
            if (typeof minRelidLength === 'number' && currRelid.length < minRelidLength) {
                takenRelids[currRelid] = true;
            } else if (typeof relidLength === 'number' && currRelid.length < relidLength) {
                takenRelids[currRelid] = true;
            }

            dataBefore = loadedDataUnder(innerCore.normalize(node));
            moved = innerCore.moveNode(node, parent, takenRelids, relidLength || minRelidLength, newRelid);
            moved.base = base;
            rebindBasesUnder(innerCore.getRoot(moved), innerCore.normalize(node), moved, dataBefore);

            this.processRelidReservation(parent, this.getRelid(moved));

            // Addition to #1232
            if (isInheritedChild(parent)) {
                self.processRelidReservation(self.getParent(parent), self.getRelid(parent));
            }

            return moved;
        };

        this.copyNode = function (node, parent, relidLength) {
            var newNode,
                base = self.getBase(node);

            if (base !== null && self.isValidNewChild(parent, base) === false) {
                throw new CoreIllegalOperationError('Not allowed to copy the node under a parent that would ' +
                    'cause loop in the combined containment inheritance graph.');
            }

            relidLength = relidLength || innerCore.getProperty(parent, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY);
            newNode = innerCore.copyNode(node, parent, self.getChildrenRelids(parent, true), relidLength);
            newNode.base = node.base;
            if (typeof self.getPointerPath(node, CONSTANTS.BASE_POINTER) === 'string') {
                innerCore.setPointer(newNode, CONSTANTS.BASE_POINTER, node.base);
            }

            // The copy does not have any instances at this point -> reset the property.
            innerCore.deleteProperty(newNode, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY);

            this.processRelidReservation(parent, this.getRelid(newNode));

            // Addition to #1232
            if (isInheritedChild(parent)) {
                self.processRelidReservation(self.getParent(parent), self.getRelid(parent));
            }

            return newNode;
        };

        this.copyNodes = function (nodes, parent, relidLength) {
            // Due to inheritance we have 3 types of relations, that needs to be preserved:
            // 1. Direct relations among any two subtrees involved in the copy (same as corerel level)
            // 2. Inherited relations that goes between affected subtrees but remain the scope of the copy
            // This option means that both ends of the relation is inside an inheritance that defines the
            // relation (Example: You have inherited child A that points to inherited child B, you copy them
            // together under the same parent. If their relationship would not be flatten, then copyA would
            // point to B instead of copy B).
            // 3. Inherited relationship, when the original target is in the copy. (Example: inherited child A
            // points to container B, we copy the container of A and B as well. We expect copyA to point to copyB
            // instead of the original container B).
            // +1. If for some reason we copy an inherited child, then its base should be set properly (otherwise
            // it would lose base information).

            var copiedNodes = [],
                old2NewPath = {},
                source,
                target,
                oldTarget,
                relationsToPreserve = [],
                longestNewRelid = 0,
                relations = [],
                basePath,
                nodePath,
                node,
                tempParent, tempSrc,
                i, j, k;

            // check for loop
            for (i = 0; i < nodes.length; i += 1) {
                if (self.isValidNewChild(parent, self.getBase(nodes[i])) === false) {
                    throw new CoreIllegalOperationError('Not allowed to copy the node under a parent that would ' +
                        'cause loop in the combined containment inheritance graph.');
                }
            }
            // This collects 1 and 3
            for (i = 0; i < nodes.length; i += 1) {
                node = nodes[i];
                basePath = self.getPath(node);
                for (j = 0; j < nodes.length; j += 1) {
                    if (i === j) {
                        continue;
                    }

                    if (nodes[i] === nodes[j]) {
                        continue;
                    }

                    node = nodes[i];
                    basePath = self.getPath(node);

                    while (node) {
                        relations = innerCore.gatherRelationsAmongSubtrees(node, nodes[j]);
                        nodePath = self.getPath(node);
                        if (basePath !== nodePath) {
                            for (k = 0; k < relations.length; k += 1) {
                                relations[k].source = relations[k].source.replace(nodePath, basePath);
                                relations[k].sourceBase = relations[k].sourceBase.replace(nodePath, basePath);
                            }
                        }

                        relationsToPreserve = relations.concat(relationsToPreserve);
                        node = self.getBase(node);
                    }
                }
            }

            // Then collecting 2
            for (i = 0; i < nodes.length; i += 1) {
                for (j = 0; j < nodes.length; j += 1) {
                    if (i === j) {
                        continue;
                    }

                    if (nodes[i] === nodes[j]) {
                        continue;
                    }

                    relationsToPreserve = collectInheritanceInternalRelations(nodes[i], nodes[j])
                        .concat(relationsToPreserve);
                }
            }

            // The actual copy of nodes
            relidLength = relidLength || innerCore.getProperty(parent, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY);
            for (i = 0; i < nodes.length; i += 1) {
                node = innerCore.copyNode(nodes[i], parent, self.getChildrenRelids(parent, true), relidLength);
                copiedNodes.push(node);
                old2NewPath[self.getPath(nodes[i])] = CONSTANTS.PATH_SEP + self.getRelid(node);
                j = (self.getRelid(node) || '').length;
                if (j > longestNewRelid) {
                    longestNewRelid = j;
                }
            }

            self.processRelidReservation(parent, longestNewRelid);

            // Setting the preserved relations
            // create the relations, that have to be preserved
            for (i = 0; i < relationsToPreserve.length; i += 1) {
                if (Object.hasOwn(old2NewPath, relationsToPreserve[i].sourceBase) &&
                    Object.hasOwn(old2NewPath, relationsToPreserve[i].targetBase)) {
                    source = relationsToPreserve[i].source.replace(
                        relationsToPreserve[i].sourceBase,
                        old2NewPath[relationsToPreserve[i].sourceBase]
                    );
                    target = relationsToPreserve[i].target.replace(
                        relationsToPreserve[i].targetBase,
                        old2NewPath[relationsToPreserve[i].targetBase]
                    );

                    tempParent = parent;
                    tempSrc = source;
                    while (tempParent !== null) {
                        oldTarget = self.overlayInquiry(tempParent, tempSrc, relationsToPreserve[i].name);
                        if (oldTarget !== null && typeof oldTarget.value === 'string') {
                            self.overlayRemove(tempParent, tempSrc, relationsToPreserve[i].name, oldTarget.value);
                            tempParent = null;
                        } else {
                            tempSrc = CONSTANTS.PATH_SEP + self.getRelid(tempParent) + tempSrc;
                            tempParent = self.getParent(tempParent);
                        }
                    }
                    self.overlayInsert(parent, source, relationsToPreserve[i].name, target);
                }
            }

            // Setting bases
            for (i = 0; i < nodes.length; i += 1) {
                innerCore.setPointer(copiedNodes[i], CONSTANTS.BASE_POINTER, self.getBase(nodes[i]));
                copiedNodes[i].base = nodes[i].base;
                innerCore.deleteProperty(copiedNodes[i], CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY);
            }

            // Addition to #1232
            if (isInheritedChild(parent)) {
                self.processRelidReservation(self.getParent(parent), self.getRelid(parent));
            }

            return copiedNodes;
        };

        this.deleteNode = function (node, technical) {
            //currently we only check if the node is inherited from its parents children
            if (node && (node.base !== null || technical === true)) {
                var parent = self.getParent(node),
                    parentsBase = parent ? self.getBase(node) : null,
                    base = self.getBase(node),
                    basesParent = base ? self.getParent(node) : null;

                if (parent && parentsBase && base && basesParent) {
                    if (self.getPath(parentsBase) !== self.getPath(basesParent)) {
                        innerCore.deleteNode(node);
                    }
                } else {
                    innerCore.deleteNode(node);
                }
            }
        };

        this.getAttributeNames = function (node) {
            ASSERT(self.isValidNode(node));

            var merged = {};
            do {
                var names = innerCore.getAttributeNames(node);
                for (var i = 0; i < names.length; ++i) {
                    if (!(names[i] in merged)) {
                        merged[names[i]] = true;
                    }
                }

                node = node.base;
            } while (node);

            return Object.keys(merged);
        };

        this.getRegistryNames = function (node) {
            ASSERT(self.isValidNode(node));

            var merged = {};
            do {
                var names = innerCore.getRegistryNames(node);
                for (var i = 0; i < names.length; ++i) {
                    if (!(names[i] in merged)) {
                        merged[names[i]] = true;
                    }
                }

                node = node.base;
            } while (node);

            return Object.keys(merged);
        };

        this.getAttribute = function (node, name) {
            ASSERT(self.isValidNode(node));
            var value;
            do {
                value = innerCore.getAttribute(node, name);
                node = node.base;
            } while (value === undefined && node !== null);

            return value;
        };

        this.getRegistry = function (node, name) {
            ASSERT(self.isValidNode(node));
            var value;
            do {
                value = innerCore.getRegistry(node, name);
                node = node.base;
            } while (value === undefined && node !== null);

            return value;
        };

        this.getPointerNames = function (node) {
            ASSERT(self.isValidNode(node));

            return self.getPointerNamesFrom(node, '');
            //var merged = {};
            //do {
            //    var names = oldcore.getPointerNames(node);
            //    for (var i = 0; i < names.length; ++i) {
            //        if (!(names[i] in merged)) {
            //            merged[names[i]] = true;
            //        }
            //    }
            //
            //    node = node.base;
            //} while (node);
            //
            //return Object.keys(merged);
        };

        this.getPointerNamesFrom = function (node, source) {
            ASSERT(self.isValidNode(node));

            var merged = {};
            do {
                var names = innerCore.getPointerNamesFrom(node, source);
                for (var i = 0; i < names.length; ++i) {
                    if (!(names[i] in merged)) {
                        merged[names[i]] = true;
                    }
                }

                node = node.base;
            } while (node);

            return Object.keys(merged);
        };

        this.getPointerPathFrom = function (node, source, name) {
            ASSERT(self.isValidNode(node) && typeof name === 'string');

            return getPointerPathFromRec(node, source, name);
        };

        this.getPointerPath = function (node, name) {
            return self.getPointerPathFrom(node, '', name);
        };

        this.getChildrenPaths = function (node) {
            var path = self.getPath(node);

            var relids = self.getChildrenRelids(node);
            // Remark: It's fine to mutate this array since we're using Object.keys on the cached object..
            for (var i = 0; i < relids.length; ++i) {
                relids[i] = path + CONSTANTS.PATH_SEP + relids[i];
            }

            return relids;
        };

        this.setAttribute = function (node, name, value) {
            innerCore.setAttribute(node, name, value);

            // #1232
            if (isInheritedChild(node)) {
                self.processRelidReservation(self.getParent(node), self.getRelid(node));
            }
        };

        this.setRegistry = function (node, name, value) {
            innerCore.setRegistry(node, name, value);

            // #1232
            if (isInheritedChild(node)) {
                self.processRelidReservation(self.getParent(node), self.getRelid(node));
            }
        };
        //</editor-fold>

        //<editor-fold=Added Methods>

        //check of inheritance chain and containment hierarchy collision
        this.isInheritanceContainmentCollision = function (node, parent) {
            var bases = [];

            while (node) {
                bases.push(self.getPath(node));
                node = self.getBase(node);
            }

            while (parent) {
                if (bases.indexOf(self.getPath(parent)) !== -1) {
                    return true;
                }
                parent = self.getParent(parent);
            }
            return false;
        };

        this.getBase = function (node) {
            ASSERT(self.isValidNode(node));

            // TODO: check if base has moved
            return node.base;
        };

        this.isValidNewBase = function (node, base) {
            ASSERT(self.isValidNode(node) && (base === undefined || base === null || self.isValidNode(base)));
            var visited = {
                    containment: {},
                    inheritance: {}
                },
                result = true;

            if (!base) {
                result = true;
            } else if (isParent(base, node)) {
                result = false;
            } else if (isParentOrBaseRec(node, base, visited, true)) {
                result = false;
            } else if (isParentOrBaseRec(node, base, visited, false)) {
                result = false;
            }

            return result;
        };

        /**
         * What setBase(node, base) does with the children of the node that have data of their own.
         *   - A child the node created (the old base has no child at its relid) stays. When the new base
         *     has a child at that relid, the created child has to move to another relid.
         *   - The data of an inherited child stays when the new base has that child from the same source
         *     (a common base of the old and the new base); otherwise it is removed.
         * Nothing is done to the children when the node becomes an inherited child or has no parent.
         *
         * @returns {{remove: string[], move: string[]}} The relids of the children to remove and to move.
         */
        function getChildrenAffectedByNewBase(node, base) {
            var plan = {remove: [], move: []},
                parent = self.getParent(node),
                oldBase = self.getBase(node),
                nodeChildren,
                oldBaseChildren,
                baseChildren,
                relid,
                i;

            if (!base || !parent || self.getPath(self.getBase(parent)) === self.getPath(self.getParent(base))) {
                return plan;
            }

            // The list is cached, and the cache is not dropped when an inherited child gets its first data.
            innerCore.normalize(node).childrenRelids = null;
            nodeChildren = self.getOwnChildrenRelids(node); // We're only interested in the children with data.
            oldBaseChildren = oldBase ? self.getChildrenRelids(oldBase, true) : {};
            baseChildren = self.getChildrenRelids(base, true);

            for (i = 0; i < nodeChildren.length; i += 1) {
                relid = nodeChildren[i];
                if (oldBaseChildren[relid] === true) {
                    if (baseChildren[relid] !== true || childHasSameOrigin(node, base, relid) === false) {
                        plan.remove.push(relid);
                    }
                } else if (baseChildren[relid] === true) {
                    plan.move.push(relid);
                }
            }

            return plan;
        }

        function hasLoadedData(node) {
            var data = innerCore.normalize(node).data;

            return typeof data === 'object' && data !== null;
        }

        /**
         * Whether the loaded node holds anything of its own. A node that was only loaded, or was saved
         * after that, holds nothing but its hash.
         */
        function hasContent(node) {
            var data = innerCore.normalize(node).data,
                key;

            for (key in data) {
                if (key !== innerCore.ID_NAME && key !== CONSTANTS.MUTABLE_PROPERTY) {
                    return true;
                }
            }

            return false;
        }

        /**
         * The inherited copies of the child [relid] of the node: the child at the same place in every
         * instance of the node, in every copy of the node inside an instance of one of its containers,
         * and in the instances of those. They are found from the base pointers kept in the overlays, so
         * nothing is traversed; a copy can only be checked when the nodes on the way to it are loaded.
         *
         * @returns {{withData: string[], notLoaded: string[]}} The paths of the copies that hold something
         * of their own (data, or a relation from or to them or to something inside them), and the paths of
         * the nodes that have to be loaded before the rest can be checked.
         */
        function getInheritedCopiesOfChild(node, relid) {
            var result = {withData: [], notLoaded: []},
                root = self.getRoot(node),
                visited = {},
                queue = [node],
                paths,
                holder,
                relids,
                prefix,
                i,
                j;

            visited[self.getPath(node)] = true;

            while (queue.length > 0) {
                paths = self.getInstancePaths(queue.shift());
                for (i = 0; i < paths.length; i += 1) {
                    if (visited[paths[i]] === true) {
                        continue;
                    }
                    visited[paths[i]] = true;

                    // The copy of the node at this path. The walk stops at a node whose data is not loaded:
                    // whether anything below it has data cannot be told.
                    relids = paths[i].split(CONSTANTS.PATH_SEP);
                    holder = root;
                    for (j = 1; j < relids.length && hasLoadedData(holder); j += 1) {
                        holder = innerCore.getChild(holder, relids[j]);
                    }

                    if (hasLoadedData(holder) === false) {
                        result.notLoaded.push(self.getPath(holder));
                        continue;
                    }

                    if (hasLoadedData(innerCore.getChild(holder, relid)) === false) {
                        // Saved with a hash: whether there is anything in it shows only when it is loaded.
                        result.notLoaded.push(paths[i] + CONSTANTS.PATH_SEP + relid);
                        continue;
                    }

                    if (hasContent(innerCore.getChild(holder, relid))) {
                        result.withData.push(paths[i] + CONSTANTS.PATH_SEP + relid);
                    } else {
                        // Relations of the copy are in the overlays of the nodes above it.
                        prefix = CONSTANTS.PATH_SEP + relid;
                        for (j = holder; j; j = innerCore.getParent(j)) {
                            if (self.overlayQuery(j, prefix).length > 0) {
                                result.withData.push(paths[i] + CONSTANTS.PATH_SEP + relid);
                                break;
                            }
                            prefix = CONSTANTS.PATH_SEP + innerCore.getRelid(j) + prefix;
                        }
                    }

                    queue.push(holder);
                }
            }

            return result;
        }

        /**
         * The loaded nodes below the node at the relids where the node has, or after setBase(node, base) will
         * have, an inherited child. They are collected before the change: it takes some of them out of the tree.
         */
        function getLoadedNodesBoundToBases(node, base) {
            var relids = {},
                oldBase = self.getBase(node),
                attached = innerCore.normalize(node),
                result = [],
                stack = [],
                keys,
                n,
                i,
                key;

            if (oldBase) {
                for (key in self.getChildrenRelids(oldBase, true)) {
                    relids[key] = true;
                }
            }
            if (base) {
                for (key in self.getChildrenRelids(base, true)) {
                    relids[key] = true;
                }
            }

            for (key in relids) {
                if (attached.children[key]) {
                    stack.push(attached.children[key]);
                }
            }

            while (stack.length > 0) {
                n = stack.pop();
                result.push(n);
                keys = Object.keys(n.children || {});
                for (i = 0; i < keys.length; i += 1) {
                    if (n.children[keys[i]]) {
                        stack.push(n.children[keys[i]]);
                    }
                }
            }

            return result;
        }

        /**
         * After the base of the node changed: the loaded nodes that were bound to what the old base gave are
         * unbound (their base becomes unknown), so they are not valid nodes until they are loaded again -
         * loading binds a node to its base. These are the given nodes (the inherited children of the node and
         * what is below those) and every loaded node that reaches one of them through its bases or its parents.
         * Only the nodes in memory are visited.
         */
        function unbindNodesOfOldBase(node, bound) {
            var nodePath = self.getPath(node),
                known = new Map(),
                stale = bound.slice(),
                stack = [innerCore.normalize(innerCore.getRoot(node))],
                keys,
                n,
                i;

            function isStale(obj) {
                var result;

                if (!obj) {
                    return false;
                }
                if (known.has(obj)) {
                    return known.get(obj);
                }
                known.set(obj, false);
                result = isStale(obj.parent) || isStale(obj.base);
                known.set(obj, result);

                return result;
            }

            for (i = 0; i < bound.length; i += 1) {
                known.set(bound[i], true);
            }

            while (stack.length > 0) {
                n = stack.pop();
                if (known.get(n) !== true && isStale(n)) {
                    stale.push(n);
                }
                keys = Object.keys(n.children || {});
                for (i = 0; i < keys.length; i += 1) {
                    if (n.children[keys[i]]) {
                        stack.push(n.children[keys[i]]);
                    }
                }
            }

            for (i = 0; i < stale.length; i += 1) {
                stale[i].base = undefined;
                stale[i].unboundBy = nodePath;
            }
        }

        /**
         * The relids of the children that setBase(node, base) would move to another relid.
         */
        this.getChildrenMovedByNewBase = function (node, base) {
            return getChildrenAffectedByNewBase(node, base).move;
        };

        /**
         * @returns {object[]} The children that got a new relid: {relid, path, node}, with the old relid
         * and path, and the node at its new place.
         */
        this.setBase = function (node, base) {
            var moved = [],
                boundNodes;

            if (self.isValidNewBase(node, base) === false) {
                throw new CoreIllegalOperationError('New base would create loop in containment/inheritance tree.');
            }

            boundNodes = getLoadedNodesBoundToBases(node, base);

            if (base) {
                var parent = self.getParent(node),
                    plan = getChildrenAffectedByNewBase(node, base),
                    minRelidLength = innerCore.getProperty(node, CONSTANTS.MINIMAL_RELID_LENGTH_PROPERTY) || 0,
                    nodeChildren,
                    children = [],
                    copies,
                    parentBase,
                    baseParent,
                    i;

                // A child only moves when no inherited copy of it holds anything of its own: that would
                // stay at the old relid, on the copy of the child of the new base. Checked before any change.
                for (i = 0; i < plan.move.length; i += 1) {
                    copies = getInheritedCopiesOfChild(node, plan.move[i]);
                    if (copies.notLoaded.length > 0) {
                        throw new CoreIllegalOperationError('The new base has a child at the relid [' +
                            plan.move[i] + '] of a child created in [' + self.getPath(node) + ']: before the ' +
                            'child gets a new relid its inherited copies have to be checked, load [' +
                            copies.notLoaded.join(', ') + '] first.');
                    }
                    if (copies.withData.length > 0) {
                        throw new CoreIllegalOperationError('The new base has a child at the relid [' +
                            plan.move[i] + '] of a child created in [' + self.getPath(node) + '], and the ' +
                            'child cannot get a new relid: its inherited copies hold data or relations of ' +
                            'their own [' + copies.withData.join(', ') + '].');
                    }
                }

                // A child can only move as a loaded node (its GUID has to be kept): checked before any change.
                for (i = 0; i < plan.move.length; i += 1) {
                    children.push(innerCore.childLoaded(node, plan.move[i]) ?
                        innerCore.getChild(node, plan.move[i]) : null);
                    if (children[i] === null || children[i].base === undefined) {
                        throw new CoreIllegalOperationError('The new base has a child at the relid [' +
                            plan.move[i] + '] of a child created in [' + self.getPath(node) + ']: the child ' +
                            'has to be loaded to get a new relid, load the own children of the node first.');
                    }
                }

                if (parent) {
                    parentBase = self.getBase(parent);
                    baseParent = self.getParent(base);
                    if (self.getPath(parentBase) !== self.getPath(baseParent)) {
                        //we have to set an exact pointer only if it is not inherited child
                        innerCore.setPointer(node, CONSTANTS.BASE_POINTER, base);

                        for (i = 0; i < plan.remove.length; i += 1) {
                            innerCore.deleteChild(node, plan.remove[i]);
                        }
                    } else {
                        innerCore.deletePointer(node, CONSTANTS.BASE_POINTER); //we remove the pointer just in case
                    }
                } else {
                    //if for some reason the node doesn't have a parent it is surely not an inherited child
                    innerCore.setPointer(node, CONSTANTS.BASE_POINTER, base);
                }

                node.base = base;

                // Every relid of the node and of the new base is taken, so each of these gets a new one.
                for (i = 0; i < children.length; i += 1) {
                    moved.push({
                        relid: plan.move[i],
                        path: self.getPath(children[i]),
                        node: self.moveNode(children[i], node)
                    });
                }

                nodeChildren = self.getOwnChildrenRelids(node);

                // Handle the minimal new length propagation to the new base chain.
                for (i = 0; i < nodeChildren.length; i += 1) {
                    // Do not account for old relids..
                    if (nodeChildren[i].length <= CONSTANTS.MAXIMUM_STARTING_RELID_LENGTH) {
                        minRelidLength = nodeChildren[i].length + 1 > minRelidLength ?
                            nodeChildren[i].length + 1 : minRelidLength;
                    }
                }

                if (minRelidLength >= 2) {
                    processNewRelidLength(node, minRelidLength);
                }
            } else {
                innerCore.setPointer(node, CONSTANTS.BASE_POINTER, null);
                node.base = null;
            }

            unbindNodesOfOldBase(node, boundNodes);

            return moved;
        };

        // FIXME: Do we really need both of these??
        this.getBaseRoot = function (node) {
            ASSERT(self.isValidNode(node));
            while (node.base !== null) {
                node = node.base;
            }

            return node;
        };

        this.getTypeRoot = function (node) {
            if (node.base) {
                while (node.base !== null) {
                    node = self.getBase(node);
                }
                return node;
            } else {
                return null;
            }
        };

        this.getOwnChildrenRelids = function (node) {
            return innerCore.getChildrenRelids(node);
        };

        this.loadOwnChildren = function (node) {
            ASSERT(self.isValidNode(node));
            var relids = self.getOwnChildrenRelids(node);
            var children = [];
            for (var i = 0; i < relids.length; i++) {
                children[i] = self.loadChild(node, relids[i]);
            }
            return TASYNC.call(function (n) {
                var newn = [];
                for (var i = 0; i < n.length; i++) {
                    if (n[i] !== null) {
                        newn.push(n[i]);
                    }
                }
                return newn;
            }, TASYNC.lift(children));
        };

        this.getOwnAttributeNames = function (node) {
            return innerCore.getAttributeNames(node);
        };

        this.getOwnRegistryNames = function (node) {
            return innerCore.getRegistryNames(node);
        };

        this.getOwnAttribute = function (node, name) {
            return innerCore.getAttribute(node, name);
        };

        this.getOwnRegistry = function (node, name) {
            return innerCore.getRegistry(node, name);
        };

        this.getOwnPointerNames = function (node) {
            ASSERT(self.isValidNode(node));
            return innerCore.getPointerNames(node);
        };

        this.getOwnPointerNamesFrom = function (node, source) {
            return innerCore.getPointerNamesFrom(node, source);
        };

        this.getOwnPointerPath = function (node, name) {
            return innerCore.getPointerPath(node, name);
        };

        this.getOwnPointerPathFrom = function (node, source, name) {
            return innerCore.getPointerPathFrom(node, source, name);
        };

        this.getOwnChildrenPaths = function (node) {
            return innerCore.getChildrenPaths(node);
        };

        this.processRelidReservation = function (node, relid) {
            if (!CONSTANTS.DOES_NOT_HAVE_RELID_CHILDREN[self.getRelid(node)] && innerCore.isValidRelid(relid)) {
                // We do not process relids for e.g. _sets and _meta.
                processNewRelidLength(node, relid.length + 1);
            }
        };

        this.isInstanceOf = function (node, baseNodeOrPath) {
            var typePath = typeof baseNodeOrPath === 'string' ? baseNodeOrPath : self.getPath(baseNodeOrPath);

            while (node) {
                if (typePath === self.getPath(node)) {
                    return true;
                }

                node = node.base;
            }

            return false;
        };

        this.getInstancePaths = function (node) {
            var instances = [],
                directCollectionPaths,
                relPath = '',
                i;

            while (node) {
                directCollectionPaths = innerCore.getCollectionPaths(node, CONSTANTS.BASE_POINTER);
                for (i = 0; i < directCollectionPaths.length; i += 1) {
                    instances.push(directCollectionPaths[i] + relPath);
                }
                relPath = CONSTANTS.PATH_SEP + innerCore.getRelid(node) + relPath;
                node = innerCore.getParent(node);
            }

            return instances;
        };

        this.loadInstances = function (node) {
            ASSERT(self.isValidNode(node));

            var instancePaths = self.getInstancePaths(node),
                instances = [],
                root = self.getRoot(node),
                i;

            for (i = 0; i < instancePaths.length; i += 1) {
                instances[i] = self.loadByPath(root, instancePaths[i]);
            }

            return TASYNC.lift(instances);
        };
        //</editor-fold>
    };

    return CoreType;
});
