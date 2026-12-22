// ==UserScript==
// @name         YouTube No Restart
// @namespace    dunkirk.sh
// @version      1.0
// @description  Stops finished videos from replaying when the tab is in the background or picture-in-picture
// @icon         https://www.youtube.com/favicon.ico
// @author       Kieran Klukas
// @homepageURL  https://tangled.org/dunkirk.sh/userscripts
// @supportURL   https://tangled.org/dunkirk.sh/userscripts/issues
// @updateURL    https://tangled.org/dunkirk.sh/userscripts/raw/main/youtube-no-restart.user.js
// @downloadURL  https://tangled.org/dunkirk.sh/userscripts/raw/main/youtube-no-restart.user.js
// @match        https://www.youtube.com/*
// @match        https://www.youtube-nocookie.com/embed/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
	// The browser sends "seekto 0" milliseconds after the end, which YouTube treats as a replay.
	const GRACE_MS = 1000;

	let finishedAt = -Infinity;

	// "pause" fires before "ended", which can land in the same millisecond as the seek.
	document.addEventListener(
		"pause",
		({ target }) => {
			if (target.ended) finishedAt = performance.now();
		},
		true,
	);

	const setActionHandler = MediaSession.prototype.setActionHandler;
	MediaSession.prototype.setActionHandler = function (action, handler) {
		if (action !== "seekto" || !handler)
			return setActionHandler.call(this, action, handler);

		return setActionHandler.call(this, action, (details) => {
			const justFinished = performance.now() - finishedAt < GRACE_MS;
			if (details.seekTime === 0 && justFinished) return;
			handler(details);
		});
	};
})();
