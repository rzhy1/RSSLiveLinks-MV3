/**
 * RSS Live Links - an RSS "live bookmark" extension for Google Chrome
 * 
 * Copyright 2010 Martin Bartlett
 *
 *    This file is part of RSS Live Links.
 *
 *    RSS Live Links is free software: you can redistribute it and/or modify
 *    it under the terms of the GNU Lesser General Public License as published by
 *    the Free Software Foundation, either version 3 of the License, or
 *    (at your option) any later version.
 *
 *    RSS Live Links is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Lesser General Public License for more details.
 *
 *    You should have received a copy of the GNU Lesser General Public License
 *    along with RSS Live Links.  If not, see <http://www.gnu.org/licenses/>.
 *
 * @version 1.0.0
 * @license GNU Lesser General Public License, http://www.gnu.org/copyleft/lesser.html
 * @author  Martin Bartlett
 */

/*
 * Bookmark processing
 */

var homeFolder;

var folderIds = {};

var feedsByFolderId = {};

var delayedUpdates = {};

var clearedFolders = {};

var firstTime = false;

var bookmarksInitialized = false;

function callBookmarks(method, args, callback) {
	if (typeof chrome !== 'undefined' && chrome.bookmarks && typeof chrome.bookmarks[method] === 'function') {
		var callArgs = args ? args.slice() : [];
		callArgs.push(function(res) {
			void chrome.runtime.lastError;
			if (callback) callback(res);
		});
		chrome.bookmarks[method].apply(chrome.bookmarks, callArgs);
		return;
	}
	chrome.runtime.sendMessage(
		{type: 'rssll_bookmarks', method: method, args: args || []},
		function(resp) {
			void chrome.runtime.lastError;
			if (callback) {
				callback(resp && !resp.error ? resp.result : undefined);
			}
		}
	);
}

function onRemovedCallback(id, info) {
	var feed = feedsByFolderId[id];
	if (feed) {
		delete folderIds[feed.url];
		saveFolderIds();
		feed.useBookmarkFolder = false;
		delete feedsByFolderId[id];
		saveOptions();
	}
}

function deleteBookmarkFolder(feed, doneFunction) {
	try {
		var folderId = folderIds[feed.url];
		if (folderId) {
			delete folderIds[feed.url];
			saveFolderIds();
			delete feedsByFolderId[folderId];
			delete clearedFolders[folderId];
			delete delayedUpdates[feed.url];
			feed.useBookmarkFolder = false;
			callBookmarks('removeTree', [folderId]);
		}
	} catch(e) { console.error("Error in 'deleteBookmarkFolder' for feed '"+feed.name+"': " + e); }
	if (doneFunction) {
		doneFunction(feed);
	} else {
		saveOptions();
	}
}

function hasBookmarkFolder(feed) {
	if (folderIds[feed.url])
		return true;
	else
		return false;
}

function renameBookmarkFolder(feed, newName) {

	var folderId = folderIds[feed.url];
	var oldName = feed.name;
	var doRename = function(nodes) {
		if ((!nodes) || nodes.length < 1) {
			console.warn("Bookmark folder for \"" + oldName + "\" has disappeared");
			deleteBookmarkFolder(feed);
		} else if (nodes[0].title == oldName) {
			callBookmarks('update', [folderId, {title: newName}], function(node) {
				if (!node) {
					console.warn("Bookmark folder for \"" + oldName + "\" has disappeared");
					deleteBookmarkFolder(feed);
				}
			});
		}
	};
	try {
		if (folderId) {
			callBookmarks('get', [folderId], doRename);
		}
	} catch(e) { console.error("Error in 'renameBookmarkFolder' for feed '"+feed.name+"': " + e); }
}

function createBookmarkFolder(feed, doneFunction, parentFolder) {
	try {
		var parentId = parentFolder ? parentFolder.id : (homeFolder ? homeFolder.id : "1");
		var parms = {parentId: parentId, title: feed.name};
		callBookmarks('create', [parms],
			function(folder) {
				if (!folder) {
					console.error("Failed to create bookmark folder \"" + feed.name + "\" in parent id " + parentId);
				} else {
					folderIds[feed.url] = folder.id;
					saveFolderIds();
					feedsByFolderId[folder.id] = feed;
				}
				if (doneFunction) {
					doneFunction(feed, folder);
				} else if (folder) {
					loadBookmarkFolder(feed, folder, doneFunction)					
				}
			}
		);
	} catch(e) { 
		console.error("Error in 'createBookmarkFolder' for feed '"+feed.name+"': " + e); 
		if (doneFunction) {
			doneFunction(feed);
		}
	}
}

function earlyInitBookmarks() {
	firstTime = loadFolderIds();
	if (typeof chrome !== 'undefined' && chrome.bookmarks && chrome.bookmarks.onRemoved) {
		chrome.bookmarks.onRemoved.addListener(onRemovedCallback);
	}
}

// 初始化结束：放行排队中的书签更新。
// 首次安装走的是 migrateBookmarks()，不会经过 feedCheckDone()，必须单独调用，
// 否则 bookmarksInitialized 永远是 false，整轮会话的书签同步都会被丢弃。
function bookmarkInitFinished() {
	if (bookmarksInitialized) {
		return;
	}
	bookmarksInitialized = true;
	for (var url in delayedUpdates) {
		var duData = delayedUpdates[url];
		delete delayedUpdates[url];
		updateBookmarkFolder(duData.feed, duData.doneFunction);
	}
}

function initBookmarks() {

	var initChanges = false;
	var feedFolderCheckCount = feedInfo.feeds.length;

	var initCheckFeedFolder = function (nodes, feed) {
		if ((!nodes) || nodes.length == 0) {
			console.warn("Unsetting useBookmarkFolder for " + feed.name + ". Bookmark folder not found");
			delete folderIds[feed.url];
			feed.useBookmarkFolder = false;
			initChanges = true;
		} else {
			var node = nodes[0];
			if (!feed.useBookmarkFolder) {
				console.warn("Correcting useBookmarkFolder for " + feed.name + ". Bookmark folder found");
				feed.useBookmarkFolder = true;
				initChanges = true;
			}
			feedsByFolderId[node.id] = feed;
			//We delay the clear/load till a first sucessful update
			//feed.folderLoading = true;
			//clearFolder(node, feed, internalLoadBookmarkFolder);
		}
	}

	var feedCheckDone = function() {
		feedFolderCheckCount--;
		if (feedFolderCheckCount <= 0) {
			if (initChanges) {
				saveFolderIds();
				saveOptions();
			}
			bookmarkInitFinished();
		}
	};

	var runFeedFolderCheck = function (feed) {
		callBookmarks('get', [folderIds[feed.url]], function(nodes1) {
			initCheckFeedFolder(nodes1, feed);
			feedCheckDone();
		});
	};

	var initCheckFeedFolders = function () {
		if (feedInfo.feeds.length === 0) {
			feedCheckDone();
			return;
		}
		for (var i = 0; i < feedInfo.feeds.length; ++i) {
			var feed = feedInfo.feeds[i];
			if (folderIds[feed.url]) {
				runFeedFolderCheck(feed);
			} else {
				if (feed.useBookmarkFolder) {
					console.warn("Unsetting useBookmarkFolder for " + feed.name + ". Bookmark folder not found");
					feed.useBookmarkFolder = false;
					initChanges = true;
				}
				feedCheckDone();
			}
		}
	};

	callBookmarks('get', ["1"], function(nodes) {
		if (!nodes || nodes.length == 0) {
			console.warn("Folder 1 not present");
			callBookmarks('get', ["0"], function(nodes1) {
				homeFolder = (nodes1 && nodes1.length > 0) ? nodes1[0] : {id: "0"};
				if (!firstTime) {
					initCheckFeedFolders();
				}
			});
		} else {
			homeFolder = nodes[0];
			if (!firstTime) {
				initCheckFeedFolders();
			}
		}
	});

	if (firstTime) {
		migrateBookmarks()
	}
}

function loadFolderIds() {
	var folderIdsJSON = localStorage["folderIds"];
	if (!folderIdsJSON) {
		saveFolderIds();
		return true;	
	} else {
		try {
			folderIds = JSON.parse(folderIdsJSON) || {};
		} catch (e) {
			console.error("Failed to parse folderIds, resetting:", e);
			folderIds = {};
		}
		return false;
	}
}

function saveFolderIds() {
	var fids = JSON.stringify(folderIds);
	saveToLocalStorage("folderIds", fids);
}

function clearFolder(folder, feed, doneFunction, doneDoneFunction) {

	console.log("Clearing bookmarks for " + feed.name);
	var nodeCount = 0;
	var nodesDeleted = function() {
		nodeCount--;
		if (nodeCount <= 0 && doneFunction) {
			doneFunction(feed, folder, doneDoneFunction);
		}
	};

	callBookmarks('getChildren', [folder.id], function(nodes){
		nodeCount = nodes ? nodes.length : 0;
		if (nodeCount == 0) {
			if (doneFunction) {
				doneFunction(feed, folder, doneDoneFunction);
			}
		} else {
			nodes.forEach( function(item) {
				if (item.url && item.url.length > 0) {
					callBookmarks('remove', [item.id], nodesDeleted);
				} else {
					callBookmarks('removeTree', [item.id], nodesDeleted);
				}
			});
		}
	});
}

function loadBookmarkFolder(feed, folder, doneFunction) {
	if (bookmarksInitialized && !feed.folderLoading) {
		internalLoadBookmarkFolder(feed, folder, doneFunction);
	}
}

function internalLoadBookmarkFolder(feed, folder, doneFunction) {
	console.log("Loading bookmarks for " + feed.name);
	feed.folderLoading = true;

	var items = feed.getItems();
	var toDo = items.length;

	var doneData = {toDo: toDo, feed: feed, doneFunction: doneFunction};

	/*
	 * Function is in utilities.js
	 */
	sortFeedItems(feed, items);

	if (items.length <= 0) {
		finishedBookmarkUpdate(doneData);
	} else {
		// 固定 index 必须串行创建，避免多个异步 create 互相覆盖插入位置。
		var createNext = function(index) {
			if (index >= items.length) return;
			createBookmark(folder.id, items[index], index, doneData, "create", function() {
				createNext(index + 1);
			});
		};
		createNext(0);
	}
}

function finishedBookmarkUpdate(data, debugString) {
	data.toDo--;
/*	if (debugString) {
		console.log("UPDATE ACTION COMPLETE FOR \"" +data.feed.name + "\": " + debugString +". toDo=" + data.toDo);
	}*/
	if (data.toDo <= 0) {
/*		if (debugString) {
			console.log("ALL UPDATE ACTIONS COMPLETE FOR \"" +data.feed.name + "\"");
		}*/
		data.feed.folderLoading = false;
		if (data.doneFunction) {
			data.doneFunction(data.feed);
		}
	}
}

function finishedCreateBookmark(newNode, item, doneData, debugString) {
	if (!newNode) {
		console.error("Failed to create bookmark \"" + item.title + "\" for feed \"" + doneData.feed.name + "\"");
	} else {
		item.bookmarkId = newNode.id;
	}
	finishedBookmarkUpdate(doneData, debugString);
}	

function createBookmark(parentId, item, index, doneData, debugString, afterFunction) {
	var finish = function() {
		if (afterFunction) {
			afterFunction();
		}
	};
	try {
		// 没有链接或非 http(s) 的条目不能建书签：chrome.bookmarks.create 拿到
		// url: undefined 时会创建成文件夹而不是书签
		if (!item || !item.url || !/^https?:\/\//i.test(item.url)) {
			console.warn("Skipping bookmark for invalid item URL in feed '" + (doneData && doneData.feed ? doneData.feed.name : '') + "'");
			finishedBookmarkUpdate(doneData, "skip invalid url");
			finish();
			return;
		}
		var myItem = item;
		var parms = {parentId: parentId, title: getItemTitle(item), url: item.url};
		if (index != undefined) {
			parms.index = index;
		}
		callBookmarks('create', [parms],
			function(newNode) {
				finishedCreateBookmark(newNode, myItem, doneData, debugString);
				finish();
			});
	} catch(e) { 
		console.error("Error in 'createBookmark' for feed '" + (doneData && doneData.feed ? doneData.feed.name : '') + "': " + e); 
		finishedBookmarkUpdate(doneData, (debugString ? (debugString + " (error)") : null));
		finish();
	}
}

function updateBookmarkFolder(feed, doneFunction) {
	var folderId = folderIds[feed.url];
	if (feed.folderLoading) {
		console.warn("NOT updating bookmarks for " + feed.name + ": folder is already being updated");
	} else if (!folderId) {
		console.log("NOT updating bookmarks for " + feed.name + ": no associated folder");
		if (doneFunction) {
			doneFunction(feed);
		}
	} else if (!bookmarksInitialized) {
		delayedUpdates[feed.url] = {feed: feed, doneFunction: doneFunction};
	} else {
		feed.folderLoading = true;
		try {
			if (!clearedFolders[folderId]) {
				if (!feed.error) {
					clearedFolders[folderId] = true;
					callBookmarks('get', [folderId], function (nodes) {
						if ((nodes) && nodes.length > 0) {
							clearFolder(nodes[0], feed, internalLoadBookmarkFolder, doneFunction);
						} else {
							console.warn("Bookmark folder for \"" + feed.name + "\" has disappeared");
							deleteBookmarkFolder(feed);
							feed.folderLoading = false;
							if (doneFunction) doneFunction(feed);
						}
					});
				} else {
					console.log("NOT clearing bookmarks for " + feed.name + ": feed is in error at the moment");
					feed.folderLoading = false;
				}
			} else {
				internalUpdateBookmarkFolder(feed, folderId, doneFunction);
			}
		} catch(e) { 
			console.error("Error in 'updateBookmarkFolder' for feed '"+feed.name+"': " + e);
			feed.folderLoading = false;
		}
	}
}

function internalUpdateBookmarkFolder(feed, folderId, doneFunction) {
	console.log("Updating bookmarks for " + feed.name);
	var doneData = {feed: feed, doneFunction: doneFunction};

	callBookmarks('getChildren', [folderId], function (bookmarks) {
		performFolderUpdates(doneData, bookmarks);
	});
}

function performFolderUpdates(doneData, bookmarks) {
	var feed = doneData.feed;
	var items = feed.getItems();
	var deletedItems =  [];
	var itemBookmarkIds = [];
	var folderBookmarkIds = [];
	var toDo = 0;

	/*
	 * Function is in utilities.js
	 */
	sortFeedItems(feed, items);

	if (!bookmarks) {
		console.warn("Bookmark folder for \"" + feed.name + "\" has disappeared");
		deleteBookmarkFolder(feed);
		finishedBookmarkUpdate(doneData, "Folder no longer exists");
		return;
	}

    // Rust computes the deterministic diff; all Chrome bookmark API calls stay in JS.
    var rust = (typeof window !== 'undefined') ? window.RSSLLRust : null;
    if (rust && rust.plan_bookmark_updates_json) {
        var rustPlan = null;
        try {
            var planItems = items.map(function (item) {
                return {
                    bookmarkId: item.bookmarkId == undefined ? null : String(item.bookmarkId),
                    added: !!item.added,
                    moved: !!item.moved,
                    modified: !!item.modified,
                    title: getItemTitle(item)
                };
            });
            var planBookmarks = bookmarks.map(function (bookmark) {
                return { id: String(bookmark.id), title: bookmark.title || '' };
            });
            rustPlan = JSON.parse(rust.plan_bookmark_updates_json(
                JSON.stringify(planItems), JSON.stringify(planBookmarks)
            ));
        } catch (error) {
            console.warn('[RSS Live Links] Rust bookmark planner fallback:', error);
        }
        if (rustPlan) {
            doneData.toDo = rustPlan.toDo;
            if (rustPlan.toDo <= 0) {
                finishedBookmarkUpdate(doneData, "nothing to do");
                return;
            }
            var rustFolderId = folderIds[feed.url];
            // 串行执行：动作里带固定 index，并发发送会打乱顺序或越界
            var runRustAction = function (actions, position) {
                if (position >= actions.length) {
                    return;
                }
                var next = function () { runRustAction(actions, position + 1); };
                var action = actions[position];
                try {
                    if (action.kind === 'create') {
                        createBookmark(rustFolderId, items[action.index], action.index, doneData, "create", next);
                    } else if (action.kind === 'move') {
                        callBookmarks('move', [action.bookmarkId, {parentId: rustFolderId, index: action.index}], function () {
                            finishedBookmarkUpdate(doneData, "move");
                            next();
                        });
                    } else if (action.kind === 'update') {
                        callBookmarks('update', [action.bookmarkId, {title: action.title}], function () {
                            finishedBookmarkUpdate(doneData, "update");
                            next();
                        });
                    } else if (action.kind === 'delete') {
                        callBookmarks('remove', [action.bookmarkId], function () {
                            finishedBookmarkUpdate(doneData, "delete");
                            next();
                        });
                    } else {
                        next();
                    }
                } catch (error) {
                    console.error("Error executing Rust bookmark plan action '" + action.kind + "': " + error);
                    finishedBookmarkUpdate(doneData, action.kind);
                    next();
                }
            };
            runRustAction(rustPlan.actions, 0);
            return;
        }
    }

	//Collect the bookmark IDs on the items
	items.forEach(function(item) {
		if (item.bookmarkId != undefined) {
			itemBookmarkIds[item.bookmarkId] = true;
		}
	});

	//Collect the bookmark IDs in the folder and mark those we no longer have
	bookmarks.forEach(function(bookmark) {
		if (!itemBookmarkIds[bookmark.id]) {
			deletedItems.push(bookmark);
		} else {
			folderBookmarkIds[bookmark.id] = true;
		}
	});

	//Count the actions we need to take
	toDo = deletedItems.length;
	var creates = 0;
	var moves = 0;
	var updates = 0;
	items.forEach(function(item) {
		if (item.added || item.bookmarkId == undefined || !folderBookmarkIds[item.bookmarkId]) {
			++toDo;
			++creates;
		} else {
			if (item.moved) {
				++toDo;
				++moves;
			}	
			if (item.modified) {
				++toDo;
				++updates;
			}
		}
	});
	
	doneData.toDo = toDo;

	if (toDo <= 0) {
		// Nothing to do :-)
		finishedBookmarkUpdate(doneData, "nothing to do");
		return;
	}

	var folderId = folderIds[feed.url];
	// 按固定 index 串行执行所有 JS 回退操作，防止并发 create/move 造成书签顺序错乱。
	var actions = [];
	for (var j = 0; j < items.length; ++j) {
		var item = items[j];
		if (item.added || item.bookmarkId == undefined || !folderBookmarkIds[item.bookmarkId]) {
			actions.push({kind: "create", item: item, index: j});
		} else {
			if (item.moved) actions.push({kind: "move", item: item, index: j});
			if (item.modified) actions.push({kind: "update", item: item});
		}
	}
	deletedItems.forEach(function(bookmark) { actions.push({kind: "delete", bookmark: bookmark}); });

	var runNext = function(position) {
		if (position >= actions.length) return;
		var action = actions[position];
		var next = function() { runNext(position + 1); };
		try {
			if (action.kind === "create") {
				createBookmark(folderId, action.item, action.index, doneData, "create", next);
			} else if (action.kind === "move") {
				callBookmarks('move', [action.item.bookmarkId, {parentId: folderId, index: action.index}], function() {
					finishedBookmarkUpdate(doneData, "move");
					next();
				});
			} else if (action.kind === "update") {
				callBookmarks('update', [action.item.bookmarkId, {title: getItemTitle(action.item)}], function() {
					finishedBookmarkUpdate(doneData, "update");
					next();
				});
			} else if (action.kind === "delete") {
				callBookmarks('remove', [action.bookmark.id], function() {
					finishedBookmarkUpdate(doneData, "delete");
					next();
				});
			}
		} catch(e) {
			console.error("Bookmark " + action.kind + " failed:", e);
			finishedBookmarkUpdate(doneData, action.kind);
			next();
		}
	};
	runNext(0);
}

/* getItemTitle lives in utilities.js */

/*
 * One-time function for converting "RSS Live Links" folders to the
 * new way of doing things in 1.5
 */
function migrateBookmarks() {

	var done = false;

	var foldersToDo = feedInfo.feeds.length;

	var migrationComplete = function() {
		foldersToDo--;
		if (foldersToDo <= 0) {
			console.log("RSS Live Links home folder conversion complete");
			saveOptions();
			bookmarkInitFinished();
		}
	}
	
	var migrationLoad = function (feed, folder) {
		internalLoadBookmarkFolder(feed, folder, migrationComplete);
	};

	var fullLoad = function (dummyFeed, parentFolder) {
		for (var i = 0; i < feedInfo.feeds.length; ++i) {
			var feed = feedInfo.feeds[i];
			feed.useBookmarkFolder = true;
			feed.folderLoading = true;
			createBookmarkFolder(feed, migrationLoad, parentFolder);
		}
	};

	var getFolderChildren = function (nodes) {
		var folders = [];
		/*
		 * Breadth first check - the folder, if it is present, is most likely
		 * to be on the toolbar
		 */
		for (var i = 0; (!done) && i < nodes.length; ++i) {
			var node = nodes[i];
			if ((!node.url) || node.url == "") {	
				if (node.title == "RSS Live Links") {
					done = true;
					console.log("Found RSS Live Links home folder. Converting to new style");
					clearFolder(node, null, fullLoad);
				} else if (node.children) {
					folders.push(node);
				}
			}
		}
		for (var i = 0; (!done) && i < folders.length; ++i) {
			getFolderChildren(folders[i].children);
		}
	}

	var scanFolders = function(nodes) {
		if (nodes) {
			getFolderChildren(nodes);
		}
		if (!done) {
			console.log("RSS Live Links home folder not found - no conversion necessary");
			// 没有旧文件夹可迁移：初始化到此结束，否则书签更新会一直排队
			bookmarkInitFinished();
		} else if (feedInfo.feeds.length === 0) {
			// 没有订阅就不存在待完成的迁移，直接结束
			bookmarkInitFinished();
		}
	}

	callBookmarks('getTree', [], scanFolders);
}
