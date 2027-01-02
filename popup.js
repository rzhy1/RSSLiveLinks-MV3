/**
 * RSS Live Links - an RSS "live bookmark" extension for Google Chrome
 * 
 * Copyright 2010 Martin Bartlett
 *
 * This file has been conservatively optimized for performance using DocumentFragment
 * for batch DOM updates and caching loop lengths.
 */

window.addEventListener("load", bootstrap, false);

function setStaticEventListeners() {
	document.body.addEventListener("keydown", keyDownHandler, false);
	document.body.addEventListener("contextmenu", function () {return false;}, false);
	allread.addEventListener("click", allFeedsRead, false);
	allmark.addEventListener("click", allFeedsMark, false);
	refresh.addEventListener("click", reloadAllFeeds, false);
	open_options.addEventListener("click", function () {bgBridge.send('openExtensionPage', ['options.html']);}, false);
	close_popup.addEventListener("click", function () {window.close()}, false);
	help.addEventListener("click", function (evt) {
		if (evt) evt.preventDefault();
		bgBridge.send('openExtensionPage', ['updated.html']);
	}, false);
	initContextMenuProcessors();
	if (chrome.contextMenus && chrome.contextMenus.onClicked) {
		chrome.contextMenus.onClicked.addListener(contextMenuClicked);
	}
}

var tabFeedsByURL;
var feedInfo;
var feeds;
var groups;
var feedItems = [];
var dummyFeeds = [];
dummyFeeds[0] = {name: chrome.i18n.getMessage("available_feeds_title"), url: "rssllAvaliableFeeds"};

var options;
var lastOpenedFeed = null;
var unseenCount = 0;
var loadingCount = 0;
var loadingTotal = 0;      // 本轮刷新的总数，用于显示 "已更新 x/总数"
var loadingActive = false; // 是否处于一轮刷新中
var feedDataDivs = {};
var feedPositions = {};
var ctxURL2ItemDiv = {};
var ctxURL2FeedDiv = {};
var ctxURL2GroupDiv = {};
var openFeeds = [];
var currentItem;
var openFeedContainerClass = "feedContainer";
var closedContainerClass = "feedContainer";
var openCount = 0;
var tabOpened = false;
var feedDataClass = "feedData";
var dataHeightAdjustment = 202;
var useGroups = false;
var densitySettings = [3, 4, 5];

// MV3: fetch the background state snapshot, build local feed replicas,
// then run the normal UI setup.
function bootstrap() {
	bgBridge.init(true).then(function(state) {
		options = state.options;
		feedInfo = {feeds: [], feedsByURL: {}};
		(state.feeds || []).forEach(function(feedSnap) {
			var replica = makeFeedReplica(feedSnap);
			feedInfo.feedsByURL[replica.url] = feedInfo.feeds.length;
			feedInfo.feeds.push(replica);
		});
		feeds = feedInfo.feeds;
		tabFeedsByURL = state.tabFeedsByURL || {};
		openFeedContainerClass = ((options.hideOthersOnOpen == true) ? "hidingFeedContainer" : "feedContainer");
		dataHeightAdjustment = options.hideOthersOnOpen ? 72 : 202;
		bgBridge.on('feedSync', onFeedSync);
		bgBridge.on('tabFeedsSync', onTabFeedsSync);
		// 兜底清理：把当前活跃标签页列表发给后台，清除已关闭标签残留的候选源
		try {
			chrome.tabs.query({}, function(tabs) {
				void chrome.runtime.lastError;
				if (tabs) {
					bgBridge.send('reconcileTabFeeds', [tabs.map(function(t) { return t.id; })]);
				}
			});
		} catch (e) { /* tabs 权限不可用时跳过兜底清理 */ }
		main();
	}).catch(function(e) {
		console.error("Failed to initialize popup bridge:", e);
	});
}

// A background feed updated - sync the local replica and refresh its display
function onFeedSync(msg) {
	var idx = feedInfo.feedsByURL[msg.feed.url];
	if (idx == undefined) {
		return;
	}
	var replica = feedInfo.feeds[idx];
	if (!replica) {
		return;
	}
	var prevImageSrc = replica.imageSrc;
	applyFeedSnapshot(replica, msg.feed);
	// 图标地址变化时也要重绘，否则后台修正后的站点图标不会显示
	feedUpdated(replica, msg.isUpdated || (prevImageSrc !== replica.imageSrc));
}

function onTabFeedsSync(msg) {
	tabFeedsByURL = msg.tabFeedsByURL || {};
	if (typeof availableFeedsTitle !== "undefined" && availableFeedsTitle) {
		setAvailableTitle();
	}
	// 已展开的“可用源”列表必须同步重建，不能只更新后台数据副本。
	if (typeof availableDataContainer !== "undefined" && availableDataContainer && !availableDataContainer.empty) {
		while (availableDataContainer.firstChild) {
			availableDataContainer.removeChild(availableDataContainer.firstChild);
		}
		availableDataContainer.empty = true;
		buildAvailableFeeds(availableDataContainer);
	}
}

// Report popup closure (plus any displayed-but-unseen items) to the background
function notifyPopupClosed() {
	var payload = {};
	if (lastOpenedFeed) {
		payload.feedUrl = lastOpenedFeed.url;
		payload.seenGuids = [];
		lastOpenedFeed.getItems().forEach(function(item) {
			if (item.displayed) {
				payload.seenGuids.push(item.guid);
			}
		});
	}
	bgBridge.send('popupClosed', [payload]);
}

function main() {
	try {
	setStaticEventListeners();
	feedContainer.className = closedContainerClass;
	window.addEventListener("pagehide", notifyPopupClosed, {once: true});

	var styleSheets = document.styleSheets;
	applyStyleOptions(styleSheets, options);
	var popupHeight = options.popupHeight ? options.popupHeight : 800;
	var popupWidth = options.popupWidth ? options.popupWidth : 600;
	var styleSheet = styleSheets[styleSheets.length-1];
	styleSheet.addRule(".dataUnderline", "display: " + (options.hideOthersOnOpen ? "none;" : "block;"));
	styleSheet.addRule("#feedContainer", "width: " + popupWidth + "px;");
	styleSheet.addRule(".feedContainer", "max-height: " + popupHeight + "px;");
	styleSheet.addRule(".feedData", "max-height: " + (popupHeight-dataHeightAdjustment) + "px;");
	styleSheet.addRule(".item", "padding-bottom: " + (densitySettings[options.popupDensity] ?? 3) + "px;");

	bgBridge.send('checkLocalStorageIntegrity');
	groups = options.groups;
	useGroups = (groups != undefined && options.useGroups);

	initToolbar();
	if (options.showAvailable) {
		styleAvailable();
	}

	var len = feeds.length;
	if (len == 0) {
		feedsMessageDiv.innerText=chrome.i18n.getMessage("no_feeds");
		feedsMessageDiv.style.display = "block";
		return;
	}

	var groupTag = chrome.i18n.getMessage("group_name_tag");
	var ungroupedFeeds = [];
	var groupedFeeds =[];
	var nextFeedPos = 0;
	
    // 优化点 1: 使用 DocumentFragment
	var mainFragment = document.createDocumentFragment();
	var groupFragment;

	for (var pos = 0; pos < len; ++pos) {
		var feedToAdd = feeds[pos];
		var feedGroup = feedToAdd.group;
		if (useGroups && feedGroup != undefined && groups[feedGroup] != undefined) {
			var groupIndex = groups[feedGroup] + 1;
			var groupFeed = dummyFeeds[groupIndex];
			if (!groupFeed) {
				groupFeed = {name: groupTag + ": " + feedGroup, url: "group:" + feedGroup, feeds: []};
				dummyFeeds[groupIndex] = groupFeed;
				if (!groupFragment) {
					groupFragment = document.createDocumentFragment();
				}
			}
			feedToAdd.popupGroupIdx = groupIndex;
			groupFeed.feeds.push(feedToAdd);
		} else {
			ungroupedFeeds.push(feedToAdd);
		}
	};

	if (groupFragment) {
		for (var i = 1, dummyLen = dummyFeeds.length; i < dummyLen; ++i) {
			var groupFeed = dummyFeeds[i];
			if (groupFeed) {
				groupFragment.appendChild(createGroupDiv(groupFeed, i-1));
				setGroupTitleClass(groupFeed);
				var groupFeeds = groupFeed.feeds;
				for (var j = 0, groupFeedsLen = groupFeeds.length; j < groupFeedsLen; ++j) {
					var myFeed = groupFeeds[j];
					groupedFeeds[nextFeedPos] = myFeed;
					feedPositions[myFeed.url] = nextFeedPos++;
				}
			}
		}
		// 一次性插入所有分组
		feedContainer.insertBefore(groupFragment, availableDiv);
	}

	feeds = groupedFeeds.concat(ungroupedFeeds);
	// concat 生成的是新数组：必须把 feedInfo 的引用与索引同步过来，
	// 否则后台推送的 feedSync 会更新旧数组/错位下标
	feedInfo.feeds = feeds;
	feedInfo.feedsByURL = feedPositions;

	for (var j = nextFeedPos, feedsLen = feeds.length; j < feedsLen; ++j) {
		var feedToAdd = feeds[j];
		feedPositions[feedToAdd.url] = j;
		mainFragment.appendChild(createFeedDiv(feedToAdd, j));
	}
	// 一次性插入所有无分组的源
	feedContainer.insertBefore(mainFragment, availableDiv);

	if (options.openFirst) {
	   if (len == 1) {
			openDiv(feeds[0], false, false);
	   } else if (len > 1) {
			showNext({shiftKey: false});
	   }
	}
	} catch (e) {
		var stack = e.stack.replace(/^[^\(]+?[\n$]/gm, '')
			.replace(/^\s+at\s+/gm, '')
			.replace(/^Object.<anonymous>\s*\(/gm, '{anonymous}()@')
			.split('\n');
		bgBridge.send('logMsg', ['Popup processing error. type: ' + e.type + ", message: " + e.message + "\r\n" + "Stack Trace: " +stack]);
	}
}

function buildGroupContent(group, div) {
	div.empty=false;
	var groupFeeds = group.feeds;
	var feedDiv;
    var fragment = document.createDocumentFragment(); // 优化点 1
	for (var i = 0, len = groupFeeds.length; i < len; ++i) {
		var groupFeed = groupFeeds[i];
		feedDiv = createFeedDiv(groupFeed, feedPositions[groupFeed.url], feedDiv, div);
		fragment.appendChild(feedDiv);
	}
    div.appendChild(fragment);
}

function buildAvailableFeeds(dataDiv) {
	dataDiv.empty=false;
	var content = document.createElement('div');
	content.className = feedDataClass;
    var fragment = document.createDocumentFragment(); // 优化点 1

	var tabFeedDivs = [];
	for (var tabFeedURL in tabFeedsByURL) {
		tabFeedDivs.push(createTabFeedDiv(tabFeedsByURL[tabFeedURL].feed));
	}

	if (tabFeedDivs.length <= 0) {
		var item = document.createElement("div");
		item.className = "message_item";
		item.textContent = chrome.i18n.getMessage("no_available_feeds");
		fragment.appendChild(item);
	} else {
		tabFeedDivs.sort(function(a, b) {return a.itemName.localeCompare(b.itemName);});
		for (var pos = 0, len = tabFeedDivs.length; pos < len; ++pos) {
			fragment.appendChild(tabFeedDivs[pos]);
		};
	}
    content.appendChild(fragment);
	dataDiv.appendChild(content);
}

function getContentDetails(feedObject, dataDiv) {
	var content = document.createElement('div');
	content.className = feedDataClass;
	var itemsArray = feedObject.getItems();
	sortFeedItems(feedObject, itemsArray, options.sortItems);
	feedItems[feedObject.popupIdx] = itemsArray;

	var error = feedObject.error;
	dataDiv.errorMsg = error;
	if (error) {
		var item = document.createElement("div");
		item.className = "error_item";
		item.title = error;
		item.textContent = error;
		content.appendChild(item);
	}

	var unseenDivs = [];
	var divs = [];
	for (var i = 0, len = itemsArray.length; i < len; ++i) {
		createItemDiv(itemsArray[i], feedObject, i, unseenDivs, divs, dataDiv);
	}
	
	if (unseenDivs.length > 0) {
		divs = unseenDivs.concat(divs);
	}

    var fragment = document.createDocumentFragment(); // 优化点 1
	for (var i = 0, len = divs.length; i < len; ++i) {
		fragment.appendChild(divs[i]);
	}
    content.appendChild(fragment);
	return content;
}

function countUnseen() {
	unseenCount = 0;
	for (var pos = 0, len = feeds.length; pos < len; ++pos) {
		if (feeds[pos].hasUnseen()) {
			unseenCount++;
		}
	};
}

function countUpdating() {
	loadingCount = 0;
	for (var pos = 0, len = feeds.length; pos < len; ++pos) {
		if (feeds[pos].updating) {
			loadingCount++;
		}
	};
}

function styleAvailable() {
	availableDiv.className = "feedDiv";
	availableFeedsTitle.onclick = showData;
	availableFeedsTitle.feedIdx = -1;
	availableFeedsText.innerText = dummyFeeds[0].name;
	setAvailableTitle();
	availableDataContainer.feedTitle = availableFeedsTitle;
	availableDataContainer.openFunction = openAvailableDiv;
	availableDataContainer.closeFunction = closeAvailableDiv;
	availableDataContainer.empty = true;
	availableDataContainer.feedType = 1;
	feedDataDivs[dummyFeeds[0].url] = availableDataContainer;
}

function setAvailableTitle() {
	var className = "feedTitle readFeedTitle";
	var unsub = 0;
	var sub = 0;

	for (var tabFeedURL in tabFeedsByURL) {
		if (feedPositions[tabFeedURL] == undefined) {
			unsub++;
			className = "feedTitle unseenFeedTitle";
			break;
		} else {
			sub++;
			className = "feedTitle unreadFeedTitle";
		}
	}
	if (availableFeedsTitle.className != className)
		availableFeedsTitle.className = className;
	availableIconBox.title=chrome.i18n.getMessage("available_feeds_tooltip", [""+unsub, ""+sub]); 
}

var groupFolderIcon = "img/folder.svg";
var groupFolderOpenIcon = "img/folder_open.svg";

function setGroupIcon(groupLink, expanded) {
	if (!groupLink || !groupLink.iconBox) {
		return;
	}
	var iconImg = groupLink.iconBox.firstChild;
	if (iconImg && iconImg.tagName === "IMG") {
		var iconSrc = expanded ? groupFolderOpenIcon : groupFolderIcon;
		if (iconImg.getAttribute("src") !== iconSrc) {
			iconImg.src = iconSrc;
		}
	}
}

function createGroupDiv(group, pos) {
	var groupDiv = document.createElement("div");
	groupDiv.className = "feedDiv";
	var groupTitleDiv = document.createElement("div");
	groupTitleDiv.className = "feedTitleDiv";
	var box = document.createElement("div");
	box.className = "feedIconBox";
	var	image = document.createElement("img");
	image.className = "feedImage";
	image.src = groupFolderIcon;
	box.appendChild(image);
	groupTitleDiv.appendChild(box);

	var groupLink = document.createElement("a");
	groupLink.feedIdx = ((-2)-pos);
	groupLink.iconBox = box;
	groupLink.addEventListener("click", showData);
	var groupText = document.createElement("a");
	groupText.href = "chrome://rssll/group/"+pos;
	ctxURL2GroupDiv[groupText.href] = groupLink;
	groupText.innerText = group.name;
	groupLink.appendChild(groupText);
	groupTitleDiv.appendChild(groupLink);
	groupDiv.appendChild(groupTitleDiv);

	var dataDiv = document.createElement("div");
	dataDiv.className = "groupDataContainer";
	dataDiv.openContainerClass = "feedContainer";
	dataDiv.groupTitle = groupLink;
	groupDiv.appendChild(dataDiv);
	dataDiv.openFunction = openGroupDiv;
	dataDiv.closeFunction = closeGroupDiv;
	dataDiv.feedType = 0;
	feedDataDivs[group.url] = dataDiv;
	dataDiv.empty = true;

	return groupDiv;
}

function createFeedDiv(feed, pos, aboveDiv, container) {
	feed.popupIdx = pos;

	var feedDiv = document.createElement("div");
	if (useGroups) {
		if (aboveDiv) {
			aboveDiv.belowDiv = feedDiv;
		}
		feedDiv.container = container;
	}
	feedDiv.className = "feedDiv";
	var feedTitleDiv = document.createElement("div");
	feedTitleDiv.className = "feedTitleDiv";
	var box = document.createElement("div");
	box.className = "feedIconBox";
	var	image = document.createElement("img");
	image.className = "feedImage";
	// 任何图标地址加载失败都退回默认图标，避免显示破图
	image.onerror = function() {
		this.onerror = null;
		this.src = "img/rssll_16x16.png";
	};
	if (feed.imageSrc) {
		image.src = feed.imageSrc;
	} else {
		feed.image = image;
		image.src = "img/rssll_16x16.png";
	}
	box.appendChild(image);
	feedTitleDiv.appendChild(box);

	var feedLink = document.createElement("a");
	feedLink.feedIdx = pos;
	feedLink.iconBox = box;
	feedLink.addEventListener("click", showData);
	var feedText = document.createElement("a");
	feedText.href = "chrome://rssll/feed/"+pos;
	ctxURL2FeedDiv[feedText.href] = feedLink;
	feedText.innerText = feed.name;
	feedLink.appendChild(feedText);
	feedTitleDiv.appendChild(feedLink);
	feedDiv.appendChild(feedTitleDiv);

	var dataDiv = document.createElement("div");
	dataDiv.className = "feedDataContainer";
	dataDiv.openContainerClass  = openFeedContainerClass;
	dataDiv.feedTitle = feedLink;
	dataDiv.feedDiv = feedDiv;
	feedDiv.appendChild(dataDiv);
	dataDiv.openFunction = openFeedDiv;
	dataDiv.closeFunction = closeFeedDiv;
	dataDiv.feedType = 1;
	feedDataDivs[feed.url] = dataDiv;
	dataDiv.empty = true;

	setFeedTitleClass(feedLink, feed, false);

	if (feed.hasUnseen()) {
		unseenCount++;
	}
	return feedDiv;
}

function setFeedTitleClass(feedLink, feed, setGroupTitle) {
	if (feedLink) {
		var feedTitleClass = "readFeedTitle";
		if (feed.error) {
			feedTitleClass = "errorFeedTitle"
		} else if (feed.hasUnseen()) {
			feedTitleClass = "unseenFeedTitle";
		} else if (feed.hasUnread()) {
			feedTitleClass = "unreadFeedTitle";
		}
		var unseenCount = feed.getUnseenCount();
		feedLink.firstChild.innerText =  feed.name + 
			(unseenCount == 0 ? "" : (" (" + unseenCount + ")"));
		feedTitleClass = "feedTitle " + feedTitleClass;
		if (feedLink.className != feedTitleClass)
			feedLink.className = feedTitleClass;
		var feedTooltip = getFeedToolTip(feed);
		feedLink.title = feedTooltip;
		if (feedLink.firstChild) feedLink.firstChild.title = feedTooltip;
		feedLink.iconBox.title = feedTooltip;
		// 后台异步识别到图标后要就地替换，否则已创建的订阅行会一直显示默认图标
		var iconImg = feedLink.iconBox.firstChild;
		if (iconImg && iconImg.tagName === "IMG" && feed.imageSrc && iconImg.getAttribute("src") !== feed.imageSrc) {
			iconImg.onerror = function() {
				this.onerror = null;
				this.src = "img/rssll_16x16.png";
			};
			iconImg.src = feed.imageSrc;
		}
	}
	if (setGroupTitle && useGroups && feed.group != undefined && groups[feed.group] != undefined) {
		var group = dummyFeeds[groups[feed.group]+1];
		if (group) {
			setGroupTitleClass(group);
		}
	}
}

function setGroupTitleClass(group) {
	if (feedDataDivs[group.url]) {
		var groupLink = feedDataDivs[group.url].groupTitle;
		var groupFeeds = group.feeds;
		var len = groupFeeds.length
		var groupTitleClass = "readFeedTitle";
		var checkUnseen = true;
		var checkUnread = true;
		var unseenCount = 0;
		for (var i = 0; i < len; ++i) {
			var feed = groupFeeds[i];
			unseenCount += feed.getUnseenCount();
			if (feed.error) {
				groupTitleClass = "errorFeedTitle";
				checkUnseen = false;
				checkUnread = false;
			} else if (checkUnseen && feed.hasUnseen()) {
				groupTitleClass = "unseenFeedTitle";
				checkUnread = false;
			} else if (checkUnread && feed.hasUnread()) {
				groupTitleClass = "unreadFeedTitle";
			}
		}
		groupTitleClass = "feedTitle " + groupTitleClass;
		groupLink.firstChild.innerText = group.name +
			(unseenCount == 0 ? "" : (" (" + unseenCount +")"));
		if (groupLink.className != groupTitleClass)
			groupLink.className = groupTitleClass;
		var groupTooltip = getGroupToolTip(group);
		groupLink.title = groupTooltip;
		if (groupLink.firstChild) groupLink.firstChild.title = groupTooltip;
		groupLink.iconBox.title = groupTooltip;
	}
}

function feedUpdated(feed, modified) {
	var dataDiv = feedDataDivs[feed.url];
	if (dataDiv) {
		if (modified || (feed.error != dataDiv.errorMsg)) {
			var openFeed = openFeeds[1];
			var dataDivOpen = (openFeed && feed.url == openFeed.url);
			if (dataDivOpen && options.askOnUpdate) {
				dataDiv.feedMessage.style.display = "block";
			} else {
				if (!dataDiv.empty) {
					dataDiv.innerHTML = "";
					dataDiv.content = undefined;
					dataDiv.errorMsg = undefined;
					dataDiv.empty = true;
					if (dataDivOpen) {
						openFeedDiv(dataDiv, feed, false, false);
					}
				}
			}
		}
		setFeedTitleClass(dataDiv.feedTitle, feed, true);
	} else if (useGroups && feed.group != undefined && groups[feed.group] != undefined) {
		setGroupTitleClass(dummyFeeds[groups[feed.group]+1]);
	}
	setLoadingMsg();
	countUnseen();
}

function refreshContent(evt) {
	var openFeed = openFeeds[1];
	if (openFeed) {
		var dataDiv = feedDataDivs[openFeed.url];
		setFeedTitleClass(dataDiv.feedTitle, openFeed, true);
		dataDiv.innerHTML = "";
		dataDiv.empty = true;
		openFeedDiv(dataDiv, openFeed, false, false);
	}
}

function showPrev(evt) {
	if (!feeds || feeds.length === 0) {
		return;
	}
	var currentPos = (openFeeds[1] ? feedPositions[openFeeds[1].url] : (feeds.length > 1 ? 1 : 0));
	// 下标缺失时归一化为末尾，避免 NaN != undefined 造成死循环
	if (typeof currentPos !== 'number' || isNaN(currentPos)) {
		currentPos = feeds.length;
	}
	if (!evt.shiftKey) {
		for (var i = currentPos-1; i != currentPos; i--) {
			if (i < 0) i = feeds.length;
            if (i === currentPos) break;
			if (feeds[i] && feeds[i].hasUnseen()) { openDiv(feeds[i], false, false); return; }
		}
		for (var i = currentPos-1; i != currentPos; i--) {
			if (i < 0) i = feeds.length;
            if (i === currentPos) break;
			if (feeds[i] && feeds[i].hasUnread()) { openDiv(feeds[i], false, false); return; }
		}
	}
	var newPos = currentPos -1;
	if (newPos < 0) newPos = feeds.length-1;
	if (newPos != currentPos) openDiv(feeds[newPos], false, false);
}

function showNext(evt) {
	if (!feeds || feeds.length === 0) {
		return;
	}
	var currentPos = (openFeeds[1] ? feedPositions[openFeeds[1].url] : feeds.length-1);
	// 下标缺失时归一化为 -1，下一次从 0 开始，避免死循环
	if (typeof currentPos !== 'number' || isNaN(currentPos)) {
		currentPos = -1;
	}
	if (!evt.shiftKey) {
		for (var i = currentPos+1; i != currentPos; i++) {
			if (i >= feeds.length) i = -1;
            if (i === currentPos) break;
			if (feeds[i] && feeds[i].hasUnseen()) { openDiv(feeds[i], false, false); return; }
		}
		for (var i = currentPos+1; i != currentPos; i++) {
			if (i >= feeds.length) i = -1;
            if (i === currentPos) break;
			if (feeds[i] && feeds[i].hasUnread()) { openDiv(feeds[i], false, false); return; }
		}
	}
	var newPos = currentPos +1;
	if (newPos >= feeds.length) newPos = 0;
	if (newPos != currentPos) openDiv(feeds[newPos], false, false);
}

function buildFeedContent(feedObject, dataDiv) {
	dataDiv.empty=false;
	var addArrows = options.hideOthersOnOpen && feeds.length > 1;
	var moreClass = addArrows ? "more" : "smallMore";
	var moreData = document.createElement("div");
	moreData.className = "moreData";
	var moreLinks = document.createElement("div");
	moreLinks.className = "moreLinks";
	moreLinks.feedIdx = feedObject.popupIdx;
	var moreCell;
	if (addArrows) {
		moreCell = document.createElement("span");
		moreCell.id = "morePrev";
		var more = document.createElement("a");
		more.className = "moreAction";
		more.innerText = "<";
		more.title=chrome.i18n.getMessage("left_arrow_tooltip");
		more.addEventListener("click", showPrev);
		moreCell.appendChild(more);
		moreLinks.appendChild(moreCell);
	}
	moreCell = document.createElement("div");
	moreCell.className = moreClass + (addArrows ? " midCell" : "");
	var more = document.createElement("a");
	more.className = "moreAction";
	more.id = "markRead";
	more.innerText = chrome.i18n.getMessage("mark_read_name");
	more.title=chrome.i18n.getMessage("mark_read_tooltip");
	more.addEventListener("click", markRead);
	moreCell.appendChild(more);
	moreLinks.appendChild(moreCell);
	moreCell = document.createElement("span");
	moreCell.className = moreClass + " midCell";
	more = document.createElement("a");
	more.className = "moreAction";
	more.id = "openAll";
	more.innerText = chrome.i18n.getMessage("open_name");
	more.title=chrome.i18n.getMessage("open_tooltip");
	more.addEventListener("click", openAll);
	moreCell.appendChild(more);
	moreLinks.appendChild(moreCell);
	moreCell = document.createElement("span");
	moreCell.className = moreClass + " midCell";
	more = document.createElement("a");
	more.className = "moreAction";
	more.id = "reload";
	more.innerText = chrome.i18n.getMessage("reload_name");
	more.title=chrome.i18n.getMessage("reload_tooltip");
	more.addEventListener("click", reloadFeedEvent);
	moreCell.appendChild(more);
	moreLinks.appendChild(moreCell);
	var moreStoriesURI = feedObject.getMoreStories();
	if (moreStoriesURI) {
		moreCell = document.createElement("span");
		moreCell.className = moreClass + (addArrows ? " midCell" : " endCell");
		more = document.createElement("a");
		more.className = "moreAction";
		more.id = "moreStories"
		more.innerText = chrome.i18n.getMessage("feed_home_name");
		more.title=chrome.i18n.getMessage("feed_home_tooltip");
		more.addEventListener("click", moreStories);
		more.link = moreStoriesURI;
		moreCell.appendChild(more);
		moreLinks.appendChild(moreCell);
	}
	if (addArrows) {
		moreCell = document.createElement("div");
		moreCell.className = "endCell";
		moreCell.id = "moreNext";
		var more = document.createElement("a");
		more.className = "moreAction";
		more.innerText = ">";
		more.title=chrome.i18n.getMessage("right_arrow_tooltip");
		more.addEventListener("click", showNext);
		moreCell.appendChild(more);
		moreLinks.appendChild(moreCell);
	}
	moreData.appendChild(moreLinks);
	moreData.appendChild(document.createElement("hr"));
	if (options.askOnUpdate) {
		var feedMessage = document.createElement("a");
		feedMessage.className = "itemTitle feedMessage";
		feedMessage.innerText = chrome.i18n.getMessage("updates_pending_msg");
		feedMessage.onclick = refreshContent
		feedMessage.style.display = "none";
		moreData.appendChild(feedMessage);
		dataDiv.feedMessage = feedMessage;
	}
	var fragment = document.createDocumentFragment();
	fragment.appendChild(moreData);
	var content = getContentDetails(feedObject, dataDiv);
	fragment.appendChild(content);
	var dataUnderline = document.createElement("hr");
	dataUnderline.className = "dataUnderline";
	fragment.appendChild(dataUnderline);
	dataDiv.contentDiv = content;
	dataDiv.appendChild(fragment);
}

function getItem(idxs) {
	return (idxs[0] < 0 ? tabFeedsByURL[idxs[1]].feed : feedItems[idxs[0]][idxs[1]]);
}

function createTabFeedDiv(tabFeed) {

	var idxs = [-1, tabFeed.url];

	var itemDiv = document.createElement("div");
	itemDiv.className = "item";
	itemDiv.itemIdxs = idxs;
	itemDiv.itemName = tabFeed.name;
	var title = document.createElement("a");
	title.itemIdxs = idxs;
	
	var titleText = document.createElement("span");

	titleText.title = redactSecrets(tabFeed.url);
	title.onclick = addTabFeed;
	if (feedPositions[tabFeed.url] == undefined) {
		title.className = "itemTitle unsubscribedTitle";
		title.subscribed = false;
	} else {
		title.className = "itemTitle subscribedTitle";
		titleText.title += "\n" + chrome.i18n.getMessage("subscribed_feed_tooltip");
		title.subscribed = true;
	}

	var feedName = tabFeed.name.replace(/[\f\n\t\v\0]/g, ' ');
	titleText.innerText = trim11(feedName);
	title.appendChild(titleText);
	itemDiv.appendChild(title);

	return itemDiv;
}

function addTabFeed(event) {
	var tabFeedTitle = event.currentTarget;
	var tabFeed = getItem(event.currentTarget.itemIdxs);
	if (event.shiftKey) {
		showUrl(tabFeed.url, false);
		return;
	} else if (!tabFeedTitle.subscribed) {
		bgBridge.call('addSubscriptionFromPopup', [tabFeed, false]).then(function(newFeedSnap) {
			if (newFeedSnap) {
				var newFeed = makeFeedReplica(newFeedSnap);
				feeds.push(newFeed);
				feedInfo.feeds = feeds;
				feedPositions[newFeed.url] = feeds.length - 1;
				feedInfo.feedsByURL[newFeed.url] = feeds.length - 1;
				feedContainer.insertBefore(createFeedDiv(newFeed, feeds.length-1), availableDiv);
				tabFeedTitle.className = "itemTitle subscribedTitle";
				tabFeedTitle.title += "\n" + chrome.i18n.getMessage("subscribed_feed_tooltip");
				tabFeedTitle.subscribed = true;
				feedsMessageDiv.style.display = "none";
				newFeed.loadFeed(options.defaultTimeout);
				setAvailableTitle();
			}
		}).catch(function(e) {
			console.error("addSubscriptionFromPopup failed:", e);
		});
	}
}

// 注意：getContentDetails 仅保留上方使用 DocumentFragment 的实现。
// 早期版本在本位置重复定义过一次同名函数（会覆盖上方实现并泄漏全局 len），已移除。

function createItemDiv(item, feedObject, i_idx, unseenDivs, divs, dataDiv) {
	var f_idx = feedObject.popupIdx;
	var itemDiv = document.createElement("div");
	var idxs = [f_idx, i_idx];
	itemDiv.className = "item";
	itemDiv.itemIdxs = idxs;
	var title = document.createElement("span");
	title.itemIdxs = idxs;

	setItemTitleClass(title, item, feedObject);

	title.dataDiv = dataDiv;
	title.addEventListener("click", openItem);
	var titleText = document.createElement("a");
	titleText.href = "chrome://rssll/item/"+f_idx+"/"+i_idx;
	ctxURL2ItemDiv[titleText.href] = title;
	titleText.innerText = getItemTitle(item);
	setItemToolTip(item, titleText);
	titleText.className = "itemTitleText";
	title.appendChild(titleText);
	itemDiv.appendChild(title);
	if (options.showUnseenFirst && !feedObject.isSeen(item.guid)) {
		unseenDivs.push(itemDiv);
	} else {
		divs.push(itemDiv);
	}
}

function setItemTitleClass(title, item, feedObject) {

	var itemTitleClass = "readItemTitle";
	if (!feedObject.isSeen(item.guid)) {
		itemTitleClass = "unseenItemTitle";
	} else if (!feedObject.isRead(item.guid)) {
		itemTitleClass = "unreadItemTitle";
	}
	setItemTitleStyles(title, itemTitleClass);
}

function setItemTitleStyles(title, itemTitleClass) {
	var className = "itemTitle " + itemTitleClass;
	if (title.className != className)
		title.className = className;
}

function createItemTooltip(item, itemText) {

	if (itemText.tooltip == undefined) {
		var toolTip = trim11(item.title || "");
		//var toolTip = "";
		if (item.pubDate) {
			//toolTip += '<br>' + chrome.i18n.getMessage("item_pubdate_tag") + ': ' + item.pubDate.toLocaleString();
			toolTip += '\n' + chrome.i18n.getMessage("item_pubdate_tag") + ': ' + item.pubDate.toLocaleString();
		}
		if (item.description) {
			var desc = trim11(unhtml(item.description));
			if (desc.length>0) {
			//	if (item.pubDate)
					toolTip += "\n----------\n";
					//toolTip += "<br>----------<br>";
				toolTip += (desc.length>200 ? desc.substring(0,197)+"..." : desc);
			}
		}
		item.toolTip = toolTip;
		itemText.tooltip = toolTip;
	}
}

function setItemToolTip(item, itemText) {
	// 仅在首次悬停时生成较重的描述文本，避免一次渲染数千条目时同步解析全部描述。
	if (itemText._rssllTooltipBound) return;
	itemText._rssllTooltipBound = true;
	itemText.addEventListener("mouseenter", function() {
		createItemTooltip(item, itemText);
		itemText.title = item.toolTip || "";
	}, {once: true});
}

function getGroupToolTip(group) {
	var groupFeeds = group.feeds;
	var feedCount = groupFeeds.length;
	var feedErrorCount = 0;
	var feedUnseenCount = 0;
	var feedUnreadCount = 0;
	var itemCount = 0;
	var itemUnseenCount = 0;
	var itemUnreadCount = 0;
	var toolTip = "";

	for (var i = 0; i < feedCount; ++i) {
		var feed = groupFeeds[i];
		if (feed.error) {
			feedErrorCount++;
		}
		itemCount += feed.getItemCount();
		var j = feed.getUnseenCount();
		if (j > 0) {
			feedUnseenCount++;
			itemUnseenCount += j;
		}
		j = feed.getUnreadCount();
		if (j > 0) {
			feedUnreadCount++;
			itemUnreadCount += j;
		}
	}

	toolTip += chrome.i18n.getMessage("group_tooltip_feeds", [""+feedCount, ""+feedUnseenCount, ""+feedUnreadCount]);
	toolTip += "\n" + chrome.i18n.getMessage("group_tooltip_items", [""+itemCount, ""+itemUnseenCount, ""+itemUnreadCount]);
	if (feedErrorCount) {
		toolTip += "\n" + chrome.i18n.getMessage("group_tooltip_errors", [""+feedErrorCount]);
	}
	return toolTip;	
}

function getFeedToolTip(feed) {
	var toolTip = feed.feedTitle ? feed.feedTitle : feed.name;
	toolTip += '\n' + redactSecrets(feed.url);
	if (feed.pubDate) {
		toolTip += '\n' + chrome.i18n.getMessage("feed_tooltip_pubdate",[feed.pubDate.toLocaleString()]);
	}
	if (feed.ttl > 0) {
		toolTip += '\n' + chrome.i18n.getMessage("feed_tooltip_ttl",[""+feed.ttl]);
	}
	if (feed.expire) {
		toolTip += '\n' + chrome.i18n.getMessage("feed_tooltip_upd",[feed.expire.toLocaleString()]);
	}
	toolTip += '\n' + chrome.i18n.getMessage("feed_tooltip_items",[""+feed.getItemCount(), ""+feed.getUnseenCount(), ""+feed.getUnreadCount()]);
	if (feed.error) {
		toolTip += "\n" + chrome.i18n.getMessage("feed_tooltip_error");
	}
	return toolTip;	
}

function showData(event) {
	var idx = event.currentTarget.feedIdx;
	var feed = idx < 0 ? dummyFeeds[(-1)-idx] : feeds[idx];
	openDiv(feed, event.altKey, event.shiftKey);
	/*
	 * We don't want to try and actualy GO to any of these URLs!
	 */
	event.returnValue = false;
	event.stopImmediatePropagation();
	event.stopPropagation();
	return false;
}

function openDiv(feed, altKey, shiftKey) {
	var targetFeedDataDiv = feedDataDivs[feed.url];
	if (targetFeedDataDiv && targetFeedDataDiv.openned) {
		genericCloseDiv(targetFeedDataDiv, feed, altKey, shiftKey)
	} else {
		genericOpenDiv(targetFeedDataDiv, feed, altKey, shiftKey)
	}
}

function genericOpenDiv(targetFeedDataDiv, feed, altKey, shiftKey) {

	if (useGroups) {
		var openGroupFeed = openFeeds[0];
	   	if (feed.popupGroupIdx && openGroupFeed != dummyFeeds[feed.popupGroupIdx]) {
			openDiv(dummyFeeds[feed.popupGroupIdx], false, false);
			if (!targetFeedDataDiv) {
				targetFeedDataDiv = feedDataDivs[feed.url];
			}
		} else if ((!feed.popupGroupIdx) && openGroupFeed) {
			genericCloseDiv(feedDataDivs[openGroupFeed.url], openGroupFeed, false, false)
		}
	}

	var targetFeedType = targetFeedDataDiv.feedType;

	if (targetFeedDataDiv.openFunction(targetFeedDataDiv,feed, altKey, shiftKey)) {
		if (openFeeds[targetFeedType]) {
			genericCloseDiv(feedDataDivs[openFeeds[targetFeedType].url], openFeeds[targetFeedType], false, false);
		}
		openFeeds[targetFeedType] = feed;
		targetFeedDataDiv.openned = true;
		if (targetFeedType === 0) {
			setGroupIcon(targetFeedDataDiv.groupTitle, true);
		}
		var feedDiv = targetFeedDataDiv.parentNode;
		feedDiv.className = "opennedFeedDiv";
		feedContainer.className = targetFeedDataDiv.openContainerClass;
		if (options.hideOthersOnOpen && feedDiv.container) {
			feedDiv.container.parentNode.className = "feedDiv";
			feedContainer.appendChild(feedDiv);
		}
		feedDiv.scrollIntoViewIfNeeded();
	}
}

function genericCloseDiv(targetFeedDataDiv, feed, altKey, shiftKey) {
	var targetFeedType = targetFeedDataDiv.feedType;
	if (targetFeedDataDiv.closeFunction(targetFeedDataDiv, feed, altKey, shiftKey)) {
		openFeeds[targetFeedType] = null;
		targetFeedDataDiv.openned = false;
		if (targetFeedType === 0) {
			setGroupIcon(targetFeedDataDiv.groupTitle, false);
		}
		var feedDiv = targetFeedDataDiv.parentNode;
		feedDiv.className = "feedDiv";
		feedContainer.className = closedContainerClass;
		if (options.hideOthersOnOpen && feedDiv.container) {
			feedDiv.container.insertBefore(feedDiv,feedDiv.belowDiv);
			feedDiv.container.parentNode.className = "opennedFeedDiv";
		}
	}
}

function openGroupDiv(div, group, altKey, shiftKey, preventButtonUpdate) {
	/*
	 * A group title has been clicked on - we simply expand the group.
	 */

	if (div.empty) {
		buildGroupContent(group, div);
	}

	if (altKey) {
		var groupFeeds = group.feeds;
		for (var i = 0; i < groupFeeds.length; ++i) {
			var feed = groupFeeds[i];
			if (shiftKey) {
				readAll(feed, false);
			} else {
				openFeedDiv(feedDataDivs[feed.url], feed, true, false, preventButtonUpdate);
			}
		}
		return false;
	}
	
	return true;
}

function closeGroupDiv(div, group, altKey, shiftKey) {
	var groupFeeds = group.feeds; 
	if (altKey) {
		for (var i = 0; i < groupFeeds.length; ++i) {
			var feed = groupFeeds[i];
			if (shiftKey) {
				readAll(feed, false);
			} else {
				openFeedDiv(feedDataDivs[feed.url], feed, true, false);
			}
		}
		return false;
	}

	for(var i = 0; i < groupFeeds.length; ++i) {
		var groupFeed = groupFeeds[i];
		if (groupFeed && feedDataDivs[groupFeed.url]) {
			var feedDiv = feedDataDivs[groupFeed.url];
			if (feedDiv.openned) {
				genericCloseDiv(feedDiv, groupFeed)
			}
		}
	}
	return true;
}

function openFeedDiv(div, feed, altKey, shiftKey, preventButtonUpdate) {
	/*
	 * A feed title has been clicked on
	 * If the shift key is pressed, simply open its URL in a
	 * new tab (return false to not affect the display).
	 *
	 * If the ALT key is pressed, then the feed content should be 
	 * marked as "seen" and (return false to not affect the display.
	 *
	 * Otherwise mark unseen titles as "displayed" and return true
	 * to effect the open.
	 */

	if (shiftKey && !altKey) {
		showUrl(feed.url, false);
		return false;
	}

	if (altKey) {
		if (shiftKey) {
			readAll(feed, false)
		} else {
			markFeedDivSeen(feed, div);
		}
		return false;
	}

	if (div) {
		if (div.empty) {
			buildFeedContent(feed, div);
		}

		var unseenItems = div.getElementsByClassName("unseenItemTitle");
		var len = unseenItems.length;
		for (var i = 0; i < len; ++i) {
			getItem(unseenItems[i].itemIdxs).displayed = true;
		}	
		lastOpenedFeed = feed;
	}
	return true;
}

function openAvailableDiv(div, feed, altKey, shiftKey) {
	if (div.empty) {
		buildAvailableFeeds(div);
	}
	return !altKey;
}

function closeFeedDiv(div, feed, altKey, shiftKey) {
	if (shiftKey) {
		showUrl(feed.url, false);
		return false;
	}

	markFeedDivSeen(feed, div);
	if (!altKey) {
		changeCurrent(div, 0);
		if (lastOpenedFeed && lastOpenedFeed.url == feed.url) {
			lastOpenedFeed = null;
		}
	}
	return (!altKey);
}

function markFeedDivSeen(feed, div) {
	if (div && !div.empty) {
		var unseenItemNodes = div.getElementsByClassName("unseenItemTitle");
		var len = unseenItemNodes.length;
		var unseenItems = []; 
		for (var i = 0; i < len; ++i) {
			unseenItems.push(unseenItemNodes[i]);
		}
		for (var i = 0; i < len; ++i) {
			/*
			 * We set the item as seen and the anchor style for every unseen 
			 * to seen now so that they show-up as seen on next opening
			 */
			var unseenItem = getItem(unseenItems[i].itemIdxs);
			feed.setSeen(unseenItem.guid);
			delete unseenItem.displayed;
			setItemTitleStyles(unseenItems[i], "unreadItemTitle");
		}
	} else {
		var items = feed.getItems();
		var len = items.length;
		var item;
		for (var i = 0; i < len; ++i) {
			feed.setSeen(items[i].guid);
		}
	}
	setFeedTitleClass((div ? div.feedTitle : null), feed, true);
}

function closeAvailableDiv(div) {
	return true;
}

function showUrl(url, focus, reuse, markFirstTab) {
	if (!url) {
		return;
	}
	if (url.indexOf("http:") != 0 && url.indexOf("https:") != 0) {
		return;
	}
	bgBridge.send('openInTab', [url, focus, reuse, !!markFirstTab]);
}

function moreStories(evt) {
	if (evt.currentTarget.link)
		showUrl(evt.currentTarget.link, false, false);
}

function reloadAllFeeds() {
    console.log("Manual refresh triggered. Scheduling all feeds by historical request duration.");
    loadingActive = false;
    loadingTotal = 0;
    feeds.forEach(function(feed) { feed.updating = true; });
    bgBridge.send('restartFeeds', [feeds.map(function(feed) { return feed.url; }), options.defaultTimeout]);
    setLoadingMsg();
}

function reloadGroup(group) {
	loadingActive = false;
	loadingTotal = 0;
	group.feeds.forEach(function(feed) { if (feed) feed.updating = true; });
	bgBridge.send('restartFeeds', [group.feeds.filter(Boolean).map(function(feed) { return feed.url; }), options.defaultTimeout]);
	setLoadingMsg();
}

function internalUpdateFeed(feed) {
	if (!feed) return;
	// 手动刷新一律让后台强制结束旧请求并重新发起（插到队首）：
	// 不能因为弹窗副本还停在 updating、或后台请求卡在传输层就被静默跳过。
	feed.updating = true;
	bgBridge.send('restartFeed', [feed.url, options.defaultTimeout]);
}

function reloadFeedEvent(evt) {
	reloadFeed(openFeeds[1]);
}

function reloadFeed(feed) {
	internalUpdateFeed(feed)
	setLoadingMsg();
}

function setLoadingMsg() {
	countUpdating();
	if (loadingCount > 0) {
		if (!loadingActive) {
			loadingActive = true;
			loadingTotal = loadingCount;
		}
		if (loadingTotal < loadingCount) {
			loadingTotal = loadingCount;
		}
		var done = Math.max(0, loadingTotal - loadingCount);
		setMsg(chrome.i18n.getMessage("feeds_loading_progress", [done + "/" + loadingTotal]));
	} else {
		clearMsg();
		loadingCount = 0;
		loadingActive = false;
		loadingTotal = 0;
	}
}

function setMsg(text) {
	msg.textContent = text == null ? "" : String(text);
}

function clearMsg() {
	msg.innerHTML = "";
}

function readAll(feed, open, selector) {
	var dataDiv = feedDataDivs[feed.url];
	if ((!dataDiv) || dataDiv.empty) {
		var items = feed.getItems();
		var len = items.length;
		var item;
		for (var i = 0; i < len; ++i) {
			item = items[i];
			if ((!selector) || selector(feed, item)) { 
				if (open) {
					if (openCount < 20) { 
						openCount++;
						feed.setRead(item.guid);
						showUrl(item.url, false, false,
							(options.focusFirstTab && !tabOpened));
						tabOpened = true;
					}
				} else {
					feed.setRead(item.guid);
				}
			}
		}
	} else {
		var links = dataDiv.contentDiv.getElementsByClassName("itemTitle");
		var len = links.length;
		var link;
		var len;
		for (var i = 0; i < len; ++i) {
			link = links[i];
			item = getItem(link.itemIdxs);
			if ((!selector) || selector(feed, item)) { 
				if (open) {
					if (openCount < 20) { 
						openCount++;
						feed.setRead(item.guid);
						setItemTitleStyles(link, "readItemTitle");
						showUrl(item.url, false, false,
							(options.focusFirstTab && !tabOpened));
						tabOpened = true;
					}
				} else {
					feed.setRead(item.guid);
					setItemTitleStyles(link, "readItemTitle");
				}
			}
		}
	}
	setFeedTitleClass((dataDiv ? dataDiv.feedTitle : null), feed, true);
}

function markRead(evt) {
    var feed = feeds[evt.currentTarget.parentNode.parentNode.feedIdx];
    readAll(feed, false);
	if (!evt.ctrlKey) {
		openDiv(feed, false, false);
	}
}

function openUnseen(feed) {
	var chooseUnseen = function(myfeed, item) {return !(myfeed.isSeen(item.guid));};
	readAll(feed, true, chooseUnseen);
}
function openUnread(feed) {
	var chooseUnread = function(myfeed, item) {return !(myfeed.isRead(item.guid));};
	readAll(feed, true, chooseUnread);
}

function openAll(event) {
	openCount = 0;
	if (event.shiftKey) {
		openUnread(feeds[event.currentTarget.parentNode.parentNode.feedIdx]);
	} else if (event.altKey) {
		readAll(feeds[event.currentTarget.parentNode.parentNode.feedIdx], true);
	} else {
		openUnseen(feeds[event.currentTarget.parentNode.parentNode.feedIdx]);
	}
	if ((event.ctrlKey ^ options.singleItem) > 0) {
		window.close();
	}
}

function openAllUnread() {
	var len = feeds.length;
	openCount = 0;
	for (var i = 0; i < len; ++i) {
		openUnread(feeds[i]);
	}
}

function openAllUnseen() {
	var len = feeds.length;
	openCount = 0;
	for (var i = 0; i < len; ++i) {
		openUnseen(feeds[i]);
	}
}

function openGroupUnread(group) {
	openCount = 0;
	for (var i = 0; i < group.feeds.length; i++) {
		openUnread(group.feeds[i]);
	}
}

function openGroupUnseen(group) {
	openCount = 0;
	for (var i = 0; i < group.feeds.length; i++) {
		openUnseen(group.feeds[i]);
	}
}

function markFeedSeen(feed) {
	openFeedDiv(feedDataDivs[feed.url], feed, true, false, true); 
}

function markFeedRead(feed) {
	openFeedDiv(feedDataDivs[feed.url], feed, true, true, true); 
}

function markGroupSeen(group) {
	openGroupDiv(feedDataDivs[group.url], group, true, false, true); 
}

function markGroupRead(group) {
	openGroupDiv(feedDataDivs[group.url], group, true, true, true); 
}

function markAllSeen() {
	var len = feeds.length;
	var feed;
	for (var i = 0; i < len; ++i) {
		markFeedSeen(feeds[i]);
	}
}

function markAllRead() {
	var len = feeds.length;
	var feed;
	for (var i = 0; i < len; ++i) {
		markFeedRead(feeds[i]);
	}
}

function allFeedsMark(evt) {
	if (evt.shiftKey)
		markAllRead();
	else
		markAllSeen();
	evt.returnValue = false;
	return false;
}

function allFeedsRead(evt) {
	var checkClose = true;
	if (evt.shiftKey) {
		openAllUnread();
	} else {
		openAllUnseen();
	}
	if (checkClose && (evt.ctrlKey ^ options.singleItem) > 0) {
		window.close();
	}
	evt.returnValue = false;
	return false;
}

function openItem(evt) {
	return realOpenItem(
		evt.currentTarget,
		evt.altKey,
		evt.ctrlKey,
		evt.shiftKey
	);
}

function realOpenItem(link, alt, ctrl, shift) {
	var titleLink = link.dataDiv.feedTitle;
	var feedObject = feeds[titleLink.feedIdx];
	changeCurrent(link.dataDiv, 0, link.parentNode);
	var linkItem = getItem(link.itemIdxs);
	if (alt && feedObject.isRead(linkItem.guid)) {
		feedObject.unsetRead(linkItem.guid);
	} else {
		feedObject.setRead(linkItem.guid);
		var closeOnOpen = ((ctrl ^ options.singleItem) != 0);
	}
	setFeedTitleClass(titleLink, feedObject, true);
	setItemTitleClass(link, linkItem, feedObject);
	if (!alt) {
		var closeOnOpen = uberShowUrl(linkItem.url, alt, ctrl, shift)
		if (closeOnOpen) {
			window.close();
		}
	}
	return false;
}

function uberShowUrl(url, alt, ctrl, shift) {
	var closeOnOpen = ((ctrl ^ options.singleItem) != 0);
	var focusOnOpen = (closeOnOpen && !tabOpened);
	showUrl(url, focusOnOpen, false,
		(options.focusFirstTab && !closeOnOpen && !tabOpened));
	tabOpened = true;
	return closeOnOpen;
}

function initToolbar() {
	allread.title = chrome.i18n.getMessage("allread_tooltip");
	allmark.title = chrome.i18n.getMessage("allmark_tooltip");
	refresh.title = chrome.i18n.getMessage("reload_all_tooltip");
	open_options.title = chrome.i18n.getMessage("open_options_tooltip");
	help.title = chrome.i18n.getMessage("open_help_tooltip");
	close_popup.title = chrome.i18n.getMessage("close_popup_tooltip");
}

function keyDownHandler(evt) {
	if (evt.keyCode == 37) {
		if (feeds.length > 1) {
			showPrev(evt);
			evt.returnValue = false;
			evt.stopImmediatePropagation();
			evt.stopPropagation();
			return false;
		}
	} else if (evt.keyCode == 39) {
		if (feeds.length > 1) {
			showNext(evt);
			evt.returnValue = false;
			evt.stopImmediatePropagation();
			evt.stopPropagation();
			return false;
		}
	} else if (evt.keyCode == 38) {  //UP
		if (feeds.length > 0) {
			if (openFeeds[1]) {
				var newItem = changeCurrent(feedDataDivs[openFeeds[1].url], -1, false, true);
				showTooltip(newItem);
			}
		}
		evt.returnValue = false;
		evt.stopImmediatePropagation();
		evt.stopPropagation();
		return false;
	} else if (evt.keyCode == 40) {  //DOWN
		if (feeds.length > 0) {
			if (openFeeds[1]) {
				var newItem = changeCurrent(feedDataDivs[openFeeds[1].url], 1, false, true);
				showTooltip(newItem);
			}
		}
		evt.returnValue = false;
		evt.stopImmediatePropagation();
		evt.stopPropagation();
		return false;
	} else if (evt.keyCode == 27 || evt.keyCode == 8) {  //ESCAPE or Backspace
		return true;
	} else if (evt.keyCode == 13) {  //ENTER
		if (currentItem) {
			realOpenItem(currentItem, evt.altKey, evt.ctrlKey, evt.shiftKey);
			if (!evt.altKey) {
				currentItem = undefined;
			}
		}
		evt.returnValue = false;
		evt.stopImmediatePropagation();
		evt.stopPropagation();
		return false;
	} else if (evt.keyCode == 82) {  //r
		if (evt.shiftKey) {
			if (evt.altKey)
				markAllRead();
			else
				openAllUnread();
			evt.returnValue = false;
			evt.stopImmediatePropagation();
			evt.stopPropagation();
			return false;
		}
		return true;
	} else if (evt.keyCode == 83) {  //S
		if (evt.shiftKey) {
			if (evt.altKey)
				markAllSeen();
			else
				openAllUnseen();
			evt.returnValue = false;
			evt.stopImmediatePropagation();
			evt.stopPropagation();
			return false;
		}
		return true;
	}
}

function showTooltip(item) {
	var target = item.getElementsByClassName("itemTitleText")[0];
	if (!target) return;
	var feedItem = (target.parentNode && getItem) ? getItem(target.parentNode.itemIdxs) : undefined;
	if (!feedItem) return;
	createItemTooltip(feedItem, target);
}

function changeCurrent(dataDiv, direction, item, scroll) {
//	var current = dataDiv.getElementsByClassName("currentItem")[0];
	var current;
	if (currentItem) {
		current = currentItem.parentNode;
		if (current) {
			current.className = "item";
			currentItem = undefined;
		}
	}
	var newCurrent;
	if (item) {
		newCurrent = item;
	} else if (direction != 0) {
		var items = dataDiv.getElementsByClassName("item");
		if (current) {
			if (direction > 0) {
				newCurrent = current.nextSibling;
				if (!newCurrent) {
					newCurrent = items[0];
				}
			} else {
				newCurrent = current.previousSibling;
			    if (!newCurrent) {
					newCurrent = items[items.length - 1];
				}
			}
		} else if (items.length > 0) {
			newCurrent = items[0];
		}
	}

	if (newCurrent) {
		newCurrent.className = "item currentItem";
		if (scroll) {
			newCurrent.scrollIntoViewIfNeeded();
		}
		currentItem = newCurrent.firstChild;
	}				
	return newCurrent;
}

/*
 * CONTEXT MENU PROCESSING
 */
function ctx_openItem(info) {
	var url = info.linkUrl;
	var link = ctxURL2ItemDiv[url];
	if (link) {
		realOpenItem(link, false, false, false);
	}
}

function ctx_markItemUnread(info) {
	var url = info.linkUrl;
	var link = ctxURL2ItemDiv[url];
	if (link) {
		var titleLink = link.dataDiv.feedTitle;
		var feedObject = feeds[titleLink.feedIdx];
		var linkItem = getItem(link.itemIdxs);
		if (feedObject.isRead(linkItem.guid)) {
			realOpenItem(link, true, false, false);
		}
	}
}

function ctx_markItemRead(info) {
	var url = info.linkUrl;
	var link = ctxURL2ItemDiv[url];
	if (link) {
		var titleLink = link.dataDiv.feedTitle;
		var feedObject = feeds[titleLink.feedIdx];
		var linkItem = getItem(link.itemIdxs);
		if (!feedObject.isRead(linkItem.guid)) {
			realOpenItem(link, true, false, false);
		}
	}
}

function ctx_reloadFeed(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		reloadFeed(feeds[link.feedIdx]);
	}
}

function ctx_openFeedHome(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		var feedObject = feeds[link.feedIdx];
		var moreStories = feedObject.getMoreStories();
		if (moreStories) {
			uberShowUrl(moreStories, false, false, false);
		}
	}
}

function ctx_markFeedSeen(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		markFeedSeen(feeds[link.feedIdx]);
	}
}

function ctx_markFeedRead(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		markFeedRead(feeds[link.feedIdx]);
	}
}

function ctx_openFeedUnseen(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		openUnseen(feeds[link.feedIdx]);
	}
}

function ctx_openFeedUnread(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		openUnread(feeds[link.feedIdx]);
	}
}

function ctx_openFeedAll(info) {
	var url = info.linkUrl;
	var link = ctxURL2FeedDiv[url];
	if (link) {
		readAll(feeds[link.feedIdx], true);
	}
}

function ctx_openOptionsPage(info) {
	bgBridge.send('openExtensionPage', ['options.html']);
}

function ctx_openAboutPage(info) {
	window.location.replace("updated.html");
}

function ctx_openAllUnread(info) {
	openAllUnread();
}

function ctx_openAllUnseen(info) {
	openAllUnseen();
}

function ctx_markAllRead(info) {
	markAllRead();
}

function ctx_markAllSeen(info) {
	markAllSeen();
}

function ctx_reloadAllFeeds(info) {
	reloadAllFeeds();
}

function ctx_reloadGroup(info) {
	var url = info.linkUrl;
	var link = ctxURL2GroupDiv[url];
	if (link) {
		reloadGroup(dummyFeeds[(-1)-link.feedIdx]);
	}
}

function ctx_markGroupRead(info) {
	var url = info.linkUrl;
	var link = ctxURL2GroupDiv[url];
	if (link) {
		markGroupRead(dummyFeeds[(-1)-link.feedIdx]);
	}
}

function ctx_openGroupUnseen(info) {
	var url = info.linkUrl;
	var link = ctxURL2GroupDiv[url];
	if (link) {
		openGroupUnseen(dummyFeeds[(-1)-link.feedIdx]);
	}
}

function ctx_openGroupUnread(info) {
	var url = info.linkUrl;
	var link = ctxURL2GroupDiv[url];
	if (link) {
		openGroupUnread(dummyFeeds[(-1)-link.feedIdx]);
	}
}

function ctx_markGroupSeen(info) {
	var url = info.linkUrl;
	var link = ctxURL2GroupDiv[url];
	if (link) {
		markGroupSeen(dummyFeeds[(-1)-link.feedIdx]);
	}
}



var contextMenuProcessors = {};

function initContextMenuProcessors() {
	contextMenuProcessors["ctxItemLink/ctxItemOpen"]     = ctx_openItem;
	contextMenuProcessors["ctxItemLink/ctxItemMarkUnread"] = ctx_markItemUnread;
	contextMenuProcessors["ctxItemLink/ctxItemMarkRead"] = ctx_markItemRead;

	contextMenuProcessors["ctxFeedLink/ctxFeedReload"]     = ctx_reloadFeed;
	contextMenuProcessors["ctxFeedLink/ctxFeedHome"] = ctx_openFeedHome;
	contextMenuProcessors["ctxFeedLink/ctxFeedOpenUnseen"] = ctx_openFeedUnseen;
	contextMenuProcessors["ctxFeedLink/ctxFeedOpenUnread"] = ctx_openFeedUnread;
	contextMenuProcessors["ctxFeedLink/ctxFeedOpenAll"] = ctx_openFeedAll;
	contextMenuProcessors["ctxFeedLink/ctxFeedMarkSeen"] = ctx_markFeedSeen;
	contextMenuProcessors["ctxFeedLink/ctxFeedMarkRead"] = ctx_markFeedRead;

	contextMenuProcessors["ctxGroupLink/ctxGroupReload"]     = ctx_reloadGroup;
	contextMenuProcessors["ctxGroupLink/ctxGroupOpenUnseen"] = ctx_openGroupUnseen;
	contextMenuProcessors["ctxGroupLink/ctxGroupOpenUnread"] = ctx_openGroupUnread;
	contextMenuProcessors["ctxGroupLink/ctxGroupMarkSeen"] = ctx_markGroupSeen;
	contextMenuProcessors["ctxGroupLink/ctxGroupMarkRead"] = ctx_markGroupRead;

	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxOpenOptionsPage"] = ctx_openOptionsPage;
	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxOpenAboutPage"] = ctx_openAboutPage;
	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxOpenAllUnreadItems"] = ctx_openAllUnread;
	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxOpenAllUnseenItems"] = ctx_openAllUnseen;
	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxMarkAllFeedsRead"] = ctx_markAllRead;
	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxMarkAllFeedsSeen"] = ctx_markAllSeen;
	contextMenuProcessors["ctxGlobalActions/_globalActionMenu/ctxReloadAllFeeds"] = ctx_reloadAllFeeds;

	contextMenuProcessors["ctxPageActions/ctxOpenOptionsPage"] = ctx_openOptionsPage;
	contextMenuProcessors["ctxPageActions/ctxOpenAboutPage"] = ctx_openAboutPage;
	contextMenuProcessors["ctxPageActions/ctxOpenAllUnreadItems"] = ctx_openAllUnread;
	contextMenuProcessors["ctxPageActions/ctxOpenAllUnseenItems"] = ctx_openAllUnseen;
	contextMenuProcessors["ctxPageActions/ctxMarkAllFeedsRead"] = ctx_markAllRead;
	contextMenuProcessors["ctxPageActions/ctxMarkAllFeedsSeen"] = ctx_markAllSeen;
	contextMenuProcessors["ctxPageActions/ctxReloadAllFeeds"] = ctx_reloadAllFeeds;

	contextMenuProcessors["ctxToolActions/ctxOpenAllUnreadItems"] = ctx_openAllUnread;
	contextMenuProcessors["ctxToolActions/ctxOpenAllUnseenItems"] = ctx_openAllUnseen;
	contextMenuProcessors["ctxToolActions/ctxMarkAllFeedsRead"] = ctx_markAllRead;
	contextMenuProcessors["ctxToolActions/ctxMarkAllFeedsSeen"] = ctx_markAllSeen;
}
function contextMenuClicked(info, tab) {

	var processor = contextMenuProcessors[info.menuItemId];
	if (processor) {
		processor(info);
	} else {
		alert ("NO PROCESSOR FOR: " + info.menuItemId);
	}
}
