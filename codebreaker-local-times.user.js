// ==UserScript==
// @name         Codebreaker Local Times
// @namespace    dunkirk.sh
// @version      1.1
// @description  Shows NSA Codebreaker Challenge timestamps in your timezone, with a live countdown to your next allowed submission
// @icon         https://nsa-codebreaker.org/favicon.ico
// @author       Kieran Klukas
// @license      MIT
// @homepageURL  https://tangled.org/dunkirk.sh/userscripts
// @supportURL   https://tangled.org/dunkirk.sh/userscripts/issues
// @updateURL    https://tangled.org/dunkirk.sh/userscripts/raw/main/codebreaker-local-times.user.js
// @downloadURL  https://tangled.org/dunkirk.sh/userscripts/raw/main/codebreaker-local-times.user.js
// @match        https://nsa-codebreaker.org/*
// @run-at       document-end
// @grant        none
// ==/UserScript==

(() => {
	const GMT_DATE = /(\w{3}, \d{1,2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT)/;
	const SKIP = "script, style, noscript, textarea, pre, code";
	const UNITS = [
		["day", 86400],
		["hour", 3600],
		["minute", 60],
		["second", 1],
	];

	const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });

	const secondsUntil = (date) => Math.round((date - Date.now()) / 1000);

	function relative(date) {
		const secs = secondsUntil(date);
		if (secs === 0) return "now";
		// Rate limits are a few minutes long, so count those down to the second.
		if (secs >= 60 && secs < 3600) return `in ${Math.floor(secs / 60)}m ${secs % 60}s`;
		const [unit, size] = UNITS.find(([, s]) => Math.abs(secs) >= s);
		return rtf.format(Math.trunc(secs / size), unit);
	}

	function absolute(date) {
		const now = new Date();
		const options = { hour: "numeric", minute: "2-digit" };
		if (date.toDateString() !== now.toDateString())
			Object.assign(options, { weekday: "short", month: "short", day: "numeric" });
		if (date.getFullYear() !== now.getFullYear()) options.year = "numeric";
		return date.toLocaleString(undefined, options);
	}

	function render(el) {
		const date = new Date(el.dateTime);
		el.firstChild.data = `${absolute(date)} (${relative(date)})`;
	}

	// The site counts timer ticks instead of checking the clock, so its button falls behind.
	function syncButton(button) {
		const box = button.closest("[id^='status-task']");
		const deadline = [...box.querySelectorAll(".cb-local-time")].at(-1);
		const secs = Math.max(0, secondsUntil(new Date(deadline.dateTime)));

		clearInterval(window[`update_${box.id.replace("-", "_")}_interval`]);
		button.value = button.value.replace(/\d+/, secs);
	}

	function localTime(gmt) {
		const el = document.createElement("time");
		el.className = "cb-local-time";
		el.dateTime = new Date(gmt).toISOString();
		el.title = el.textContent = gmt;
		return el;
	}

	function convert() {
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		const nodes = [];
		while (walker.nextNode()) nodes.push(walker.currentNode);

		for (const node of nodes) {
			if (!GMT_DATE.test(node.data) || node.parentElement.closest(SKIP)) continue;
			// Splitting on a capture group puts the dates at the odd indexes.
			const parts = node.data.split(GMT_DATE);
			node.replaceWith(...parts.map((part, i) => (i % 2 ? localTime(part) : part)));
		}
	}

	function refresh() {
		convert();
		document.querySelectorAll(".cb-local-time").forEach(render);
		document.querySelectorAll('#submit[value*="allowed in"]').forEach(syncButton);
	}

	refresh();
	setInterval(refresh, 1000);

	// The page polls for submission status and swaps the whole box out each time.
	new MutationObserver(refresh).observe(document.body, {
		childList: true,
		subtree: true,
	});
})();
