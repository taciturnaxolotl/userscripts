// ==UserScript==
// @name         Claude Counter
// @namespace    dunkirk.sh
// @version      2.1.6-userscript
// @description  Shows token count, cache timer, and usage bars on claude.ai. Merged build: hey-naf v2.0.2 fixes ported onto the Rohx24 userscript port.
// @icon         https://claude.ai/favicon.ico
// @author       Kieran Klukas, she-llac, hey-naf, Rohx24
// @license      MIT
// @homepageURL  https://tangled.org/dunkirk.sh/userscripts
// @supportURL   https://tangled.org/dunkirk.sh/userscripts/issues
// @updateURL    https://tangled.org/dunkirk.sh/userscripts/raw/main/claude-counter.user.js
// @downloadURL  https://tangled.org/dunkirk.sh/userscripts/raw/main/claude-counter.user.js
// @match        https://claude.ai/*
// @run-at       document-start
// @grant        none
// @require      https://unpkg.com/gpt-tokenizer@2.9.0/dist/o200k_base.js#sha256=4FcHdQV7fUPZvXjkdTViMHinxORSFU82tu9X/IVnz0M=
// ==/UserScript==

(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	if (CC.__ccUserscriptWrapped) return;
	CC.__ccUserscriptWrapped = true;

	CC._ccInternal = CC._ccInternal || {};
	CC._ccInternal.onGenerationStart = CC._ccInternal.onGenerationStart || (() => {});
	CC._ccInternal.onConversationData = CC._ccInternal.onConversationData || (() => {});
	CC._ccInternal.onMessageLimit = CC._ccInternal.onMessageLimit || (() => {});
	CC._ccInternal.onUrlChange = CC._ccInternal.onUrlChange || (() => {});
	CC._ccInternal.onOrgDetected = CC._ccInternal.onOrgDetected || (() => {});

	const originalFetch = window.fetch ? window.fetch.bind(window) : null;
	CC._ccInternal.originalFetch = originalFetch;

	const originalPushState = history.pushState.bind(history);
	const originalReplaceState = history.replaceState.bind(history);

	const dispatchUrlChange = () => {
		try {
			CC._ccInternal.onUrlChange();
		} catch {
			// ignore
		}
	};

	history.pushState = function (...args) {
		const result = originalPushState(...args);
		dispatchUrlChange();
		return result;
	};

	history.replaceState = function (...args) {
		const result = originalReplaceState(...args);
		dispatchUrlChange();
		return result;
	};

	window.addEventListener('popstate', dispatchUrlChange);

	if (originalFetch) {
		window.fetch = async (...args) => {
			const url = toAbsoluteUrl(args[0]);
			const opts = args[1] || {};
			const method = (opts.method || 'GET').toUpperCase();

			if (url && method === 'POST' && (url.includes('/completion') || url.includes('/retry_completion') || url.includes('/sessions/'))) {
				try {
					CC._ccInternal.onGenerationStart();
				} catch {
					// ignore
				}
			}

			// Learn the active orgId from any Claude API request
			const orgMatch = url && url.match(/^https:\/\/claude\.ai\/api\/organizations\/([^/]+)/);
			if (orgMatch && orgMatch[1]) {
				try {
					CC._ccInternal.onOrgDetected(orgMatch[1]);
				} catch {
					// ignore
				}
			}

			const response = await originalFetch(...args);
			const contentType = response.headers.get('content-type') || '';
			if (contentType.includes('event-stream')) {
				handleEventStream(response);
			}

			if (url && url.includes('/chat_conversations/') && method === 'GET') {
				const meta = getConversationMeta(url);
				if (meta) {
					handleConversationResponse(meta, response);
				}
			}

			return response;
		};
	}

	function toAbsoluteUrl(input) {
		if (typeof input === 'string') {
			if (input.startsWith('/')) return `https://claude.ai${input}`;
			return input;
		}
		if (input instanceof URL) return input.href;
		if (input instanceof Request) return input.url;
		return '';
	}

	function getConversationMeta(url) {
		const match = url.match(/^https:\/\/claude\.ai\/api\/organizations\/([^/]+)\/chat_conversations\/([^/?]+)/);
		return match ? { orgId: match[1], conversationId: match[2] } : null;
	}

	async function handleConversationResponse({ orgId, conversationId }, response) {
		try {
			const cloned = response.clone();
			const data = await cloned.json();
			if (!data || !(data.chat_messages || data.uuid || data.current_leaf_message_uuid)) return;
			CC._ccInternal.onConversationData({ orgId, conversationId, data });
		} catch {
			// ignore parse failures
		}
	}

	async function handleEventStream(response) {
		try {
			const cloned = response.clone();
			const reader = cloned.body?.getReader?.();
			if (!reader) return;
			const decoder = new TextDecoder();
			let buffer = '';

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;

				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split(/\r\n|\r|\n/);
				buffer = lines.pop() || '';
				for (const line of lines) {
					if (!line.startsWith('data:')) continue;
					const raw = line.slice(5).trim();
					if (!raw) continue;
					try {
						const json = JSON.parse(raw);
						if (json?.type === 'message_limit' && json.message_limit) {
							CC._ccInternal.onMessageLimit(json.message_limit);
						}
					} catch {
						// ignore
					}
				}
			}
		} catch {
			// best-effort; do not break claude.ai
		}
	}
})();

(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	CC.DOM = Object.freeze({
		CHAT_MENU_TRIGGER: '[data-testid="chat-menu-trigger"]',
		CHAT_HEADER_ANCHOR: '[data-testid="chat-title-menu"], [data-testid="chat-title-split"], [data-testid="chat-title-button"], [data-testid="chat-menu-trigger"], [data-testid="conversation-title"]',
		MODEL_SELECTOR_DROPDOWN: '[data-testid="model-selector-dropdown"]',
		// Only the real chat composer. Generic contenteditable/textarea matches
		// leak the usage bar onto settings, project, and artifact pages.
		CHAT_INPUT: '[data-testid="chat-input"], fieldset div[contenteditable="true"].ProseMirror',
		COMPOSER: '[data-cds="ChatComposer"], .bg-surface-3, fieldset, form',
		CHAT_PROJECT_WRAPPER: '.chat-project-wrapper'
	});

	// Userscript stand-in for chrome.storage.local (same origin as claude.ai).
	CC.storage = Object.freeze({
		get(key) {
			try {
				const raw = localStorage.getItem(key);
				return raw ? JSON.parse(raw) : null;
			} catch {
				return null;
			}
		},
		set(key, value) {
			try {
				localStorage.setItem(key, JSON.stringify(value));
			} catch {
				// ignore quota / private-mode failures
			}
		},
		remove(key) {
			try {
				localStorage.removeItem(key);
			} catch {
				// ignore
			}
		}
	});

	CC.CONST = Object.freeze({
		CACHE_WINDOW_MS: 5 * 60 * 1000,
		CONTEXT_LIMIT_TOKENS: 200000
	});

})();



(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	const ROOT_MESSAGE_ID = '00000000-0000-4000-8000-000000000000';

	function stableStringify(value) {
		const seen = new WeakSet();

		const normalize = (v) => {
			if (v === null || typeof v !== 'object') return v;
			if (seen.has(v)) return '[Circular]';
			seen.add(v);

			if (Array.isArray(v)) return v.map(normalize);

			const out = {};
			for (const key of Object.keys(v).sort()) {
				out[key] = normalize(v[key]);
			}
			return out;
		};

		try {
			return JSON.stringify(normalize(value));
		} catch {
			return '';
		}
	}

	function getTokenizer() {
		return globalThis.GPTTokenizer_o200k_base || null;
	}

	function countTokens(text) {
		if (!text) return 0;
		const tokenizer = getTokenizer();
		if (!tokenizer?.countTokens) return 0;
		try {
			return tokenizer.countTokens(text);
		} catch {
			return 0;
		}
	}

	function buildTrunk(conversation) {
		const messages = Array.isArray(conversation?.chat_messages) ? conversation.chat_messages : [];
		const byId = new Map();
		for (const msg of messages) {
			if (msg?.uuid) byId.set(msg.uuid, msg);
		}

		const leaf = conversation?.current_leaf_message_uuid;
		if (!leaf) return [];

		const trunk = [];
		let currentId = leaf;
		while (currentId && currentId !== ROOT_MESSAGE_ID) {
			const msg = byId.get(currentId);
			if (!msg) break;
			trunk.push(msg);
			currentId = msg.parent_message_uuid;
		}

		trunk.reverse();
		return trunk;
	}

	function isCountableContentItem(item) {
		if (!item || typeof item !== 'object') return false;
		if (typeof item.type !== 'string') return false;
		if (item.type === 'thinking' || item.type === 'redacted_thinking') return false;
		if (item.type === 'image' || item.type === 'document') return false;
		return true;
	}

	function stringifyCountableContentItem(item) {
		if (!isCountableContentItem(item)) return '';

		// Common fast-path for text blocks.
		if (item.type === 'text' && typeof item.text === 'string') return item.text;

		// Tool blocks: include observable payloads deterministically, but exclude "thinking".
		if (item.type === 'tool_use') {
			const minimal = {
				id: item.id,
				name: item.name,
				input: item.input
			};
			return stableStringify(minimal);
		}

		if (item.type === 'tool_result') {
			const minimal = {
				tool_use_id: item.tool_use_id,
				is_error: item.is_error,
				content: item.content
			};
			return stableStringify(minimal);
		}

		// Fallback: keep only known-ish textual fields to avoid pulling in huge binary-ish blobs.
		const minimal = {};
		if (typeof item.text === 'string') minimal.text = item.text;
		if (typeof item.title === 'string') minimal.title = item.title;
		if (typeof item.url === 'string') minimal.url = item.url;
		if (typeof item.content === 'string') minimal.content = item.content;
		if (Array.isArray(item.content)) minimal.content = item.content;
		if (Object.keys(minimal).length === 0) return '';
		return stableStringify(minimal);
	}

	function stringifyMessageCountables(message) {
		const parts = [];

		// Message content blocks (primary source for tools, text, etc).
		const content = Array.isArray(message?.content) ? message.content : [];
		for (const item of content) {
			const s = stringifyCountableContentItem(item);
			if (s) parts.push(s);
		}

		// Attachment extracted content (observable, already text).
		const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
		for (const a of attachments) {
			if (typeof a?.extracted_content === 'string' && a.extracted_content) {
				parts.push(a.extracted_content);
			}
		}

		return parts.join('\n');
	}

	async function hashString(str) {
		if (!crypto?.subtle?.digest) return null;
		try {
			const data = new TextEncoder().encode(str);
			const buffer = await crypto.subtle.digest('SHA-256', data);
			const bytes = new Uint8Array(buffer);
			// Use first 8 bytes (64 bits) for fingerprint
			return Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
		} catch {
			return null;
		}
	}

	async function fingerprint(text) {
		if (!text) return null;
		const hash = await hashString(text);
		if (!hash) return null;
		return `${text.length}:${hash}`;
	}

	class TokenCache {
		constructor() {
			this._byMessageId = new Map(); // uuid -> { fp, tokens }
		}

		async getMessageTokens(messageId, messageText) {
			const fp = await fingerprint(messageText);
			if (!fp) return countTokens(messageText);
			const cached = this._byMessageId.get(messageId);
			if (cached && cached.fp === fp) return cached.tokens;

			const tokens = countTokens(messageText);
			this._byMessageId.set(messageId, { fp, tokens });
			return tokens;
		}

		pruneToMessageIds(keepIds) {
			const keep = new Set(keepIds);
			for (const id of this._byMessageId.keys()) {
				if (!keep.has(id)) this._byMessageId.delete(id);
			}
		}
	}

	const tokenCache = new TokenCache();

	async function computeConversationMetrics(conversation) {
		const trunk = buildTrunk(conversation);
		const trunkIds = trunk.map((m) => m.uuid).filter(Boolean);
		tokenCache.pruneToMessageIds(trunkIds);

		let totalTokens = 0;
		let lastAssistantMs = null;

		for (const msg of trunk) {
			if (msg?.sender === 'assistant' && msg?.created_at) {
				const msgMs = Date.parse(msg.created_at);
				if (!lastAssistantMs || msgMs > lastAssistantMs) {
					lastAssistantMs = msgMs;
				}
			}

			const msgText = stringifyMessageCountables(msg);
			const msgTokens = msg?.uuid ? await tokenCache.getMessageTokens(msg.uuid, msgText) : countTokens(msgText);
			totalTokens += msgTokens;
		}
		const cachedUntil = lastAssistantMs ? lastAssistantMs + CC.CONST.CACHE_WINDOW_MS : null;

		return {
			trunkMessageCount: trunk.length,
			totalTokens,
			lastAssistantMs,
			cachedUntil
		};
	}

	CC.tokens = { computeConversationMetrics };
})();


(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});

	function formatSeconds(totalSeconds) {
		const minutes = Math.floor(totalSeconds / 60);
		const seconds = totalSeconds % 60;
		return `${minutes}:${String(seconds).padStart(2, '0')}`;
	}

	function formatResetCountdown(timestampMs) {
		// <= 0: reset time reached
		const diffMs = timestampMs - Date.now();
		if (diffMs <= 0) return '0s';

		// < 1 min: show seconds
		const totalSeconds = Math.floor(diffMs / 1000);
		if (totalSeconds < 60) return `${totalSeconds}s`;

		// < 1 hour: show minutes
		const totalMinutes = Math.round(totalSeconds / 60);
		if (totalMinutes < 60) return `${totalMinutes}m`;

		// < 1 day: show hours
		const hours = Math.floor(totalMinutes / 60);
		const minutes = totalMinutes % 60;
		if (hours < 24) return `${hours}h ${minutes}m`;

		// >= 1 day: show days
		const days = Math.floor(hours / 24);
		const remHours = hours % 24;
		return `${days}d ${remHours}h`;
	}

	function setupTooltip(element, tooltip, { topOffset = 10 } = {}) {
		if (!element || !tooltip) return;
		if (element.hasAttribute('data-tooltip-setup')) return;
		element.setAttribute('data-tooltip-setup', 'true');
		element.classList.add('cc-tooltipTrigger');

		let pressTimer;
		let hideTimer;

		const show = () => {
			const rect = element.getBoundingClientRect();
			tooltip.style.opacity = '1';
			const tipRect = tooltip.getBoundingClientRect();

			let left = rect.left + rect.width / 2;
			if (left + tipRect.width / 2 > window.innerWidth) left = window.innerWidth - tipRect.width / 2 - 10;
			if (left - tipRect.width / 2 < 0) left = tipRect.width / 2 + 10;

			let top = rect.top - tipRect.height - topOffset;
			if (top < 10) top = rect.bottom + 10;

			tooltip.style.left = `${left}px`;
			tooltip.style.top = `${top}px`;
			tooltip.style.transform = 'translateX(-50%)';
		};

		const hide = () => {
			tooltip.style.opacity = '0';
			clearTimeout(hideTimer);
		};

		element.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'touch' || e.pointerType === 'pen') {
				pressTimer = setTimeout(() => {
					show();
					hideTimer = setTimeout(hide, 3000);
				}, 500);
			}
		});

		element.addEventListener('pointerup', () => clearTimeout(pressTimer));
		element.addEventListener('pointercancel', () => {
			clearTimeout(pressTimer);
			hide();
		});

		element.addEventListener('pointerenter', (e) => {
			if (e.pointerType === 'mouse') show();
		});

		element.addEventListener('pointerleave', (e) => {
			if (e.pointerType === 'mouse') hide();
		});
	}

	const METER_HINT = 'The bar shows your usage.\nThe line marks where you are in the window.';
	const LENGTH_HINT_BASE = "Approximate tokens (excludes system prompt).\nUses a generic tokenizer, may differ from Claude's count.";
	const LENGTH_HINT = `${LENGTH_HINT_BASE}\nBecomes invalid after context compaction.\nBar scale: 200k tokens (Claude's maximum context length, will compact before then).`;
	const LENGTH_HINT_FULL = `${LENGTH_HINT_BASE}\nThis count is invalid after compaction.`;
	const clampPct = (n) => Math.max(0, Math.min(100, n));
	const el = (tag, className = '', textContent = '') => Object.assign(document.createElement(tag), { className, textContent });

	function makeMeter(label, hours) {
		const meter = {
			label,
			windowMs: hours * 60 * 60 * 1000,
			pct: 0,
			resetMs: null,
			group: el('div', 'cc-usageGroup'),
			text: el('span', 'cc-usageText cc-muted'),
			bar: el('div', 'cc-bar cc-bar--usage'),
			fill: el('div', 'cc-bar__fill'),
			marker: el('div', 'cc-bar__marker')
		};
		meter.bar.append(meter.fill, meter.marker);
		renderMeter(meter);
		return meter;
	}

	// Unknown or expired windows render as an empty 0% bar
	function setMeter(meter, win) {
		const known = typeof win?.utilization === 'number';
		const width = known ? clampPct(win.utilization) : 0;
		meter.pct = known ? Math.round(win.utilization * 10) / 10 : 0;
		meter.resetMs = known && win.resets_at ? Date.parse(win.resets_at) : null;
		meter.fill.style.width = `${width}%`;
		meter.fill.classList.toggle('cc-warn', width >= 90);
		renderMeter(meter);
	}

	function renderMeter(meter) {
		const { label, pct, resetMs, windowMs, text, marker } = meter;
		text.textContent = resetMs
			? `${label}: ${pct}% \u00b7 resets in ${formatResetCountdown(resetMs)}`
			: `${label}: ${pct}%`;
		marker.classList.toggle('cc-hidden', !resetMs);
		if (resetMs) marker.style.left = `${clampPct(100 - ((resetMs - Date.now()) / windowMs) * 100)}%`;
	}

	function makeTooltip(text) {
		const tip = document.createElement('div');
		tip.className = 'cc-tooltip';
		// Inline the hidden state so a rebuilt <head> (404 page, hard route
		// swaps) can't strand the tooltip as visible text at the top-left.
		tip.style.position = 'fixed';
		tip.style.opacity = '0';
		tip.style.pointerEvents = 'none';
		tip.textContent = text;
		document.body.appendChild(tip);
		return tip;
	}

	class CounterUI {
		constructor({ onUsageRefresh } = {}) {
			this.onUsageRefresh = onUsageRefresh || null;

			this.headerContainer = null;
			this.lengthGroup = null;
			this.lengthDisplay = null;
			this.cachedDisplay = null;
			this.lengthTooltip = null;
			this.lastCachedUntilMs = null;
			this.pendingCache = false;

			this.usageLine = null;
			this.meters = null;
			this.refreshingUsage = false;

			this.sessionTooltip = null;
			this.sessionHistory = [];
			this.sessionResetKey = null;

			this.domObserver = null;
		}

		initialize() {
			// Header container (tokens + cache timer)
			this.headerContainer = el('div', 'cc-header cc-hidden');
			this.lengthGroup = el('span', 'cc-headerItem');
			this.lengthDisplay = el('span', 'cc-muted');
			this.lengthBar = el('div', 'cc-bar cc-bar--mini');
			this.lengthFill = el('div', 'cc-bar__fill');
			this.cachedDisplay = el('span');
			this.cacheTimeSpan = null;

			this.lengthBar.append(this.lengthFill);
			this.lengthGroup.append(this.lengthDisplay, this.lengthBar);
			this.headerContainer.append(this.lengthGroup, this.cachedDisplay);

			// Usage line (session + weekly)
			this._initUsageLine();

			this._setupTooltips();
			this._observeDom();
		}

		_observeDom() {
			// Track pending reattach attempts independently
			let usageReattachPending = false;
			let headerReattachPending = false;

			this.domObserver = new MutationObserver(() => {
				CC.injectStyles?.();
				const usageMissing = this.usageLine && !document.contains(this.usageLine);
				const headerMissing = !document.contains(this.headerContainer);

				if (usageMissing && !usageReattachPending) {
					usageReattachPending = true;
					CC.waitForElement(CC.DOM.CHAT_INPUT, 60000).then((el) => {
						usageReattachPending = false;
						if (el) this.attachUsageLine();
					});
				}

				if (headerMissing && !headerReattachPending) {
					headerReattachPending = true;
					CC.waitForElement(CC.DOM.CHAT_HEADER_ANCHOR, 60000).then((el) => {
						headerReattachPending = false;
						if (el) this.attachHeader();
					});
				}
			});
			this.domObserver.observe(document.body, { childList: true, subtree: true });
		}

		_initUsageLine() {
			this.usageLine = el('div', 'cc-usageRow');

			this.meters = {
				five_hour: makeMeter('Session', 5),
				seven_day: makeMeter('Weekly', 24 * 7)
			};
			const { five_hour: session, seven_day: weekly } = this.meters;
			session.group.append(session.text, session.bar);
			weekly.group.classList.add('cc-usageGroup--weekly');
			weekly.group.append(weekly.bar, weekly.text);
			this.usageLine.append(session.group, weekly.group);

			this.usageLine.addEventListener('click', async () => {
				if (!this.onUsageRefresh || this.refreshingUsage) return;
				this.refreshingUsage = true;
				this.usageLine.classList.add('cc-usageRow--dim');
				try {
					await this.onUsageRefresh();
				} finally {
					this.usageLine.classList.remove('cc-usageRow--dim');
					this.refreshingUsage = false;
				}
			});
		}

		_setupTooltips() {
			this.lengthTooltip = makeTooltip(LENGTH_HINT);
			setupTooltip(
				this.lengthGroup,
				this.lengthTooltip,
				{ topOffset: 8 }
			);

			setupTooltip(
				this.cachedDisplay,
				makeTooltip("Messages sent while cached are significantly cheaper."),
				{ topOffset: 8 }
			);

			this.sessionTooltip = makeTooltip(`5-hour session window.\n${METER_HINT}`);
			setupTooltip(
				this.meters.five_hour.group,
				this.sessionTooltip,
				{ topOffset: 8 }
			);

			setupTooltip(
				this.meters.seven_day.group,
				makeTooltip(`7-day usage window.\n${METER_HINT}`),
				{ topOffset: 8 }
			);
		}

		attach() {
			this.attachHeader();
			this.attachUsageLine();
		}

		attachHeader() {
			const trigger = document.querySelector(CC.DOM.CHAT_HEADER_ANCHOR);
			if (!trigger) {
				this.headerContainer.remove();
				return;
			}
			// Legacy chat-menu-trigger sits inside a wrapper; every other anchor is mounted after directly
			const anchor =
				trigger.getAttribute('data-testid') === 'chat-menu-trigger'
					? trigger.closest(CC.DOM.CHAT_PROJECT_WRAPPER) || trigger.parentElement
					: trigger;
			if (!anchor) return;
			if (anchor.nextElementSibling !== this.headerContainer) {
				anchor.after(this.headerContainer);
			}
			this._renderHeader();
		}

		attachUsageLine() {
			if (!this.usageLine) return;

			// Primary approach (redesigned composer): Resolve from the chat input element
			// The chat input exists on both home view and active conversation views.
			const chatInput = document.querySelector(CC.DOM.CHAT_INPUT);
			if (!chatInput) {
				this.usageLine.remove();
				return;
			}
			// The input lives inside a flow child inside .bg-surface-3:
			// .bg-surface-3 > .relative.w-full.min-w-0
			const composerFlowChild = chatInput.closest('.bg-surface-3 > .relative.w-full.min-w-0') ||
			                          chatInput.closest('.relative.w-full.min-w-0');

			if (composerFlowChild && composerFlowChild.parentElement) {
				if (composerFlowChild.nextElementSibling !== this.usageLine) {
					composerFlowChild.after(this.usageLine);
				}
				return;
			}

			// If flow child structure differs, mount inside the composer box container
			const composerBox = chatInput.closest('.bg-surface-3') ||
			                    chatInput.closest('[data-cds="ChatComposer"]') ||
			                    chatInput.closest('fieldset') ||
			                    chatInput.closest('form');

			if (composerBox) {
				const targetBox = composerBox.querySelector(':scope > .bg-surface-3') || composerBox;
				if (targetBox && targetBox.lastElementChild !== this.usageLine) {
					targetBox.appendChild(this.usageLine);
				}
				return;
			}

			// Fallback approach: model selector dropdown
			const modelSelector = document.querySelector(CC.DOM.MODEL_SELECTOR_DROPDOWN);
			if (modelSelector) {
				const composer =
					modelSelector.closest(CC.DOM.COMPOSER) ||
					document.querySelector(CC.DOM.COMPOSER);
				if (composer) {
					const box = composer.querySelector(':scope > .bg-surface-3') || composer.firstElementChild;
					if (box && box.lastElementChild !== this.usageLine) {
						box.appendChild(this.usageLine);
					}
					return;
				}

				const gridContainer = modelSelector.closest('[data-testid="chat-input-grid-container"]');
				const gridArea = modelSelector.closest('[data-testid="chat-input-grid-area"]');
				const findToolbarRow = (el, stopAt) => {
					let cur = el;
					while (cur && cur !== document.body) {
						if (stopAt && cur === stopAt) break;
						if (cur !== el && cur.nodeType === 1) {
							const style = window.getComputedStyle(cur);
							if (style.display === 'flex' && style.flexDirection === 'row') {
								const buttons = cur.querySelectorAll('button').length;
								if (buttons > 1) return cur;
							}
						}
						cur = cur.parentElement;
					}
					return null;
				};

				const toolbarRow =
					(gridContainer ? findToolbarRow(modelSelector, gridArea || gridContainer) : null) ||
					findToolbarRow(modelSelector) ||
					modelSelector.parentElement?.parentElement?.parentElement;
				if (toolbarRow && toolbarRow.nextElementSibling !== this.usageLine) {
					toolbarRow.after(this.usageLine);
					return;
				}
			}

			// No recognizable composer structure: stay unmounted rather than
			// guess at a parent.
			this.usageLine.remove();
		}

		setPendingCache(pending) {
			this.pendingCache = pending;
			this.cacheTimeSpan?.classList.toggle('cc-muted', pending);
		}

		setConversationMetrics({ totalTokens, cachedUntil } = {}) {
			this.pendingCache = false;

			if (typeof totalTokens !== 'number') {
				this.lengthDisplay.textContent = '';
				this.cachedDisplay.textContent = '';
				this.lastCachedUntilMs = null;
				this._renderHeader();
				return;
			}

			const pct = clampPct((totalTokens / CC.CONST.CONTEXT_LIMIT_TOKENS) * 100);
			this.lengthDisplay.textContent = `~${totalTokens.toLocaleString()} tokens`;

			// Past ~100% the context has been compacted, so the count is stale
			const isFull = pct >= 99.5;
			this.lengthDisplay.style.opacity = isFull ? '0.5' : '';
			this.lengthBar.classList.toggle('cc-hidden', isFull);
			this.lengthFill.style.width = `${pct}%`;
			this.lengthTooltip.textContent = isFull ? LENGTH_HINT_FULL : LENGTH_HINT;

			// Cache timer
			const now = Date.now();
			if (typeof cachedUntil === 'number' && cachedUntil > now) {
				this.lastCachedUntilMs = cachedUntil;
				const secondsLeft = Math.max(0, Math.ceil((cachedUntil - now) / 1000));
				this.cacheTimeSpan = el('span', 'cc-cacheTime', formatSeconds(secondsLeft));
				this.cachedDisplay.replaceChildren(el('span', 'cc-muted', 'cached for\u00A0'), this.cacheTimeSpan);
			} else {
				this.lastCachedUntilMs = null;
				this.cacheTimeSpan = null;
				this.cachedDisplay.textContent = '';
			}

			this._renderHeader();
		}

		_renderHeader() {
			this.headerContainer.classList.toggle('cc-hidden', !this.lengthDisplay.textContent);
			this.cachedDisplay.classList.toggle('cc-hidden', !this.cachedDisplay.textContent);
		}

		_updateSessionTooltip() {
			if (!this.sessionTooltip) return;
			const baseText = `5-hour session window.\n${METER_HINT}`;
			if (this.sessionHistory && this.sessionHistory.length > 0) {
				const historyLine = this.sessionHistory
					.map((v) => (v === 0 ? '0' : `${v}%`))
					.join(' -> ');
				this.sessionTooltip.textContent = `${historyLine}\n${baseText}`;
			} else {
				this.sessionTooltip.textContent = baseText;
			}
		}

		_updateSessionHistory(resetsAt, currentPct) {
			if (!resetsAt) {
				this.sessionHistory = [];
				this.sessionResetKey = null;
				this._updateSessionTooltip();
				return;
			}

			// New window: pick up whatever the last page load stored for it
			let storedResetsAt = this.sessionResetKey;
			let storedHistory = this.sessionHistory;
			if (this.sessionResetKey !== resetsAt) {
				const data = CC.storage.get('claude_session_history');
				storedResetsAt = data?.resets_at ?? null;
				storedHistory = data?.history ?? null;
			}

			let history;
			if (storedResetsAt === resetsAt && Array.isArray(storedHistory) && storedHistory.length > 0) {
				history = [...storedHistory];
			} else {
				history = currentPct > 0 ? [0, currentPct] : [0];
			}

			const lastVal = history[history.length - 1];
			if (currentPct > lastVal) {
				history.push(currentPct);
				if (history.length > 5) {
					history = history.slice(-5);
				}
			} else if (currentPct < lastVal) {
				history = currentPct > 0 ? [0, currentPct] : [0];
			}

			this.sessionHistory = history;
			this.sessionResetKey = resetsAt;
			this._updateSessionTooltip();
			CC.storage.set('claude_session_history', { resets_at: resetsAt, history });
		}

		setUsage(usage) {
			const { five_hour: session, seven_day: weekly } = this.meters;
			const weeklyOnly = !usage?.five_hour && !!usage?.seven_day;
			session.group.classList.toggle('cc-hidden', weeklyOnly);
			weekly.group.classList.toggle('cc-usageGroup--single', weeklyOnly);

			for (const [key, meter] of Object.entries(this.meters)) setMeter(meter, usage?.[key]);
			this._updateSessionHistory(session.resetMs ? usage.five_hour.resets_at : null, session.pct);
		}

		tick() {
			// Cache countdown
			const now = Date.now();
			if (this.lastCachedUntilMs && this.lastCachedUntilMs > now) {
				const secondsLeft = Math.max(0, Math.ceil((this.lastCachedUntilMs - now) / 1000));
				if (this.cacheTimeSpan) {
					this.cacheTimeSpan.textContent = formatSeconds(secondsLeft);
				}
			} else if (this.lastCachedUntilMs && this.lastCachedUntilMs <= now) {
				this.lastCachedUntilMs = null;
				this.cacheTimeSpan = null;
				this.pendingCache = false;
				this.cachedDisplay.textContent = '';
				this._renderHeader();
			}

			for (const meter of Object.values(this.meters)) renderMeter(meter);
		}
	}

	CC.ui = {
		CounterUI
	};
})();


(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	if (CC.__ccUserscriptStarted) return;
	CC.__ccUserscriptStarted = true;

	const STYLE_ID = 'cc-userscript-styles';
	const STYLES = `
.cc-header,
.cc-usageRow {
	font-size: 12px;
	font-variant-numeric: tabular-nums;
	user-select: none;
}

.cc-muted {
	color: color-mix(in srgb, currentColor 60%, transparent);
}

/* Header: tokens + cache timer, inline beside the chat title */
.cc-header {
	display: inline-flex;
	align-items: center;
	gap: 8px;
	margin-left: 6px;
	white-space: nowrap;
}

.cc-headerItem {
	display: inline-flex;
	align-items: center;
	gap: 8px;
}

/* Usage row: sits under the composer chin, aligned with its text */
.cc-usageRow {
	display: flex;
	align-items: center;
	gap: 16px;
	width: 100%;
	box-sizing: border-box;
	padding: 0 16px 10px;
	cursor: pointer;
	transition: opacity 150ms ease;
}

.cc-usageRow--dim {
	opacity: 0.6;
}

.cc-usageGroup {
	display: flex;
	align-items: center;
	gap: 8px;
	flex: 1;
	min-width: 0;
}

.cc-usageGroup--weekly {
	justify-content: flex-end;
}

.cc-usageGroup--weekly.cc-usageGroup--single {
	flex-direction: row-reverse;
}

.cc-usageText {
	white-space: nowrap;
}

/* Bars derive every color from the surrounding text, so they follow the theme */
.cc-bar {
	position: relative;
	overflow: hidden;
	height: 4px;
	border-radius: 2px;
	background: color-mix(in srgb, currentColor 14%, transparent);
}

.cc-bar__fill {
	width: 0%;
	height: 100%;
	border-radius: inherit;
	background: color-mix(in srgb, currentColor 50%, transparent);
	transition: width 300ms ease, background-color 300ms ease;
}

.cc-bar__fill.cc-warn {
	background: #e5484d;
}

.cc-bar__marker {
	position: absolute;
	top: 0;
	bottom: 0;
	width: 2px;
	margin-left: -1px;
	background: currentColor;
	pointer-events: none;
}

.cc-bar--mini {
	width: 48px;
	flex: none;
}

.cc-bar--usage {
	flex: 1;
}

.cc-tooltip {
	position: fixed;
	z-index: 9999;
	padding: 4px 8px;
	border-radius: 6px;
	font-size: 12px;
	white-space: pre-line;
	background: light-dark(#ffffff, #30302e);
	color: light-dark(#141413, #faf9f5);
	box-shadow: 0 2px 8px rgb(0 0 0 / 0.2);
	user-select: none;
	pointer-events: none;
	opacity: 0;
	transition: opacity 200ms ease;
}

.cc-tooltipTrigger {
	-webkit-touch-callout: none;
	-webkit-user-select: none;
	user-select: none;
	cursor: help;
}

.cc-hidden {
	display: none !important;
}
`;

	function injectStyles() {
		if (document.getElementById(STYLE_ID)) return;
		const style = document.createElement('style');
		style.id = STYLE_ID;
		style.textContent = STYLES;
		(document.head || document.documentElement).appendChild(style);
	}
	CC.injectStyles = injectStyles;

	function getConversationId() {
		const match = window.location.pathname.match(/\/chat\/([^/?]+)/);
		return match ? match[1] : null;
	}

	function getOrgIdFromCookie() {
		try {
			return document.cookie
				.split('; ')
				.find((row) => row.startsWith('lastActiveOrg='))
				?.split('=')[1] || null;
		} catch {
			return null;
		}
	}

	// Cookie -> localStorage -> cached -> /api/organizations. The cookie alone
	// is not reliable on the redesigned app.
	async function getOrgId() {
		if (currentOrgId) return currentOrgId;

		const fromCookie = getOrgIdFromCookie();
		if (fromCookie) {
			currentOrgId = fromCookie;
			return currentOrgId;
		}

		try {
			const lsOrg = localStorage.getItem('lastActiveOrg') || localStorage.getItem('currentOrganizationId');
			if (lsOrg) {
				currentOrgId = lsOrg;
				return currentOrgId;
			}
		} catch {}

		const cachedOrg = CC.storage.get('claude_last_org_id');
		if (cachedOrg) {
			currentOrgId = cachedOrg;
			return currentOrgId;
		}

		try {
			const fetchImpl = CC._ccInternal?.originalFetch || window.fetch;
			const res = await fetchImpl('https://claude.ai/api/organizations', { credentials: 'include' });
			if (res.ok) {
				const orgs = await res.json();
				if (Array.isArray(orgs) && orgs.length > 0) {
					const activeOrg = orgs.find((o) => o?.active) || orgs[0];
					const id = activeOrg?.id || activeOrg?.uuid;
					if (id) {
						currentOrgId = id;
						CC.storage.set('claude_last_org_id', id);
						return currentOrgId;
					}
				}
			}
		} catch {}

		return null;
	}

	function waitForElement(selector, timeoutMs) {
		return new Promise((resolve) => {
			const existing = document.querySelector(selector);
			if (existing) {
				resolve(existing);
				return;
			}

			let timeoutId;
			const observer = new MutationObserver(() => {
				const el = document.querySelector(selector);
				if (el) {
					if (timeoutId) clearTimeout(timeoutId);
					observer.disconnect();
					resolve(el);
				}
			});

			const startObserving = () => {
				const target = document.body || document.documentElement;
				if (target) observer.observe(target, { childList: true, subtree: true });
			};

			if (document.body || document.documentElement) {
				startObserving();
			} else {
				window.addEventListener('DOMContentLoaded', startObserving, { once: true });
			}

			if (timeoutMs) {
				timeoutId = setTimeout(() => {
					observer.disconnect();
					resolve(null);
				}, timeoutMs);
			}
		});
	}

	CC.waitForElement = waitForElement;

	function parseUsageFromUsageEndpoint(raw) {
		if (!raw || typeof raw !== 'object') return null;

		const normalizeWindow = (w, hours) => {
			if (!w || typeof w !== 'object') return null;
			if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
			const utilization = Math.max(0, Math.min(100, w.utilization));
			const resets_at = typeof w.resets_at === 'string' ? w.resets_at : null;
			return { utilization, resets_at, window_hours: hours };
		};

		const fiveHour = normalizeWindow(raw.five_hour, 5);
		const sevenDay = normalizeWindow(raw.seven_day, 24 * 7);

		if (!fiveHour && !sevenDay) return null;
		return { five_hour: fiveHour, seven_day: sevenDay };
	}

	function parseUsageFromMessageLimit(raw) {
		if (!raw?.windows || typeof raw.windows !== 'object') return null;

		const normalizeWindow = (w, hours) => {
			if (!w || typeof w !== 'object') return null;
			if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
			const utilization = Math.max(0, Math.min(100, w.utilization * 100));
			const resets_at = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)
				? new Date(w.resets_at * 1000).toISOString()
				: null;
			return { utilization, resets_at, window_hours: hours };
		};

		const fiveHour = normalizeWindow(raw.windows['5h'], 5);
		const sevenDay = normalizeWindow(raw.windows['7d'], 24 * 7);

		if (!fiveHour && !sevenDay) return null;
		return { five_hour: fiveHour, seven_day: sevenDay };
	}

	let currentConversationId = null;
	let currentOrgId = null;

	let usageState = null;
	let usageResetMs = { five_hour: null, seven_day: null };
	let lastUsageSseMs = 0;
	let usageFetchInFlight = false;
	let lastUsageUpdateMs = 0;
	const rolloverHandledForResetMs = { five_hour: null, seven_day: null };

	const ui = new CC.ui.CounterUI({
		onUsageRefresh: async () => {
			await refreshUsage();
		}
	});

	const originalFetch = CC._ccInternal?.originalFetch || (window.fetch ? window.fetch.bind(window) : null);

	function applyUsageUpdate(normalized, source) {
		if (!normalized) return;
		const now = Date.now();
		usageState = normalized;
		persistUsage(normalized, currentOrgId || getOrgIdFromCookie());
		lastUsageUpdateMs = now;
		if (source === 'sse') lastUsageSseMs = now;
		usageResetMs.five_hour = normalized.five_hour?.resets_at ? Date.parse(normalized.five_hour.resets_at) : null;
		usageResetMs.seven_day = normalized.seven_day?.resets_at ? Date.parse(normalized.seven_day.resets_at) : null;
		ui.setUsage(normalized);
	}

	// Persist last usage snapshot so bars survive reloads (the /usage endpoint
	// returns null windows on free plan until the next message streams message_limit).
	function persistUsage(normalized, orgId) {
		CC.storage.set('claude_usage_state', { orgId, usage: normalized });
	}

	function restoreCachedUsage() {
		const entry = CC.storage.get('claude_usage_state');
		const cached = entry?.usage;
		if (cached && entry.orgId === getOrgIdFromCookie() && (cached.five_hour || cached.seven_day)) {
			return cached;
		}
		return null;
	}

	function clearPersistedUsage() {
		CC.storage.remove('claude_usage_state');
	}

	function updateOrgIdIfNeeded(newOrgId) {
		if (newOrgId && typeof newOrgId === 'string' && newOrgId !== currentOrgId) {
			currentOrgId = newOrgId;
		}
	}

	async function requestUsage(orgId) {
		if (!originalFetch) return null;
		const res = await originalFetch(`https://claude.ai/api/organizations/${orgId}/usage`, {
			method: 'GET',
			credentials: 'include'
		});
		return await res.json();
	}

	async function requestConversation(orgId, conversationId) {
		if (!originalFetch) return null;
		const url = `https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=true&rendering_mode=messages&render_all_tools=true`;
		const res = await originalFetch(url, {
			method: 'GET',
			credentials: 'include'
		});
		const json = await res.json();
		return json;
	}

	async function refreshUsage() {
		const orgId = await getOrgId();
		if (!orgId) return;
		updateOrgIdIfNeeded(orgId);

		if (usageFetchInFlight) return;
		usageFetchInFlight = true;
		let raw;
		try {
			raw = await requestUsage(orgId);
		} catch {
			return;
		} finally {
			usageFetchInFlight = false;
		}

		const parsed = parseUsageFromUsageEndpoint(raw);

		// Endpoint reachable but reports no windows. Only clear when nothing is
		// live (free plan returns nulls even mid-window while SSE data is fresh).
		if (raw && typeof raw === 'object' && !parsed) {
			const nowMs = Date.now();
			const hasLiveWindow =
				(usageResetMs.five_hour && nowMs < usageResetMs.five_hour) ||
				(usageResetMs.seven_day && nowMs < usageResetMs.seven_day);
			if (!hasLiveWindow) {
				usageState = null;
				usageResetMs.five_hour = null;
				usageResetMs.seven_day = null;
				clearPersistedUsage();
				ui.setUsage({});
			}
			return;
		}

		applyUsageUpdate(parsed, 'usage');
	}

	async function refreshConversation() {
		if (!currentConversationId) {
			ui.setConversationMetrics();
			return;
		}

		const orgId = await getOrgId();
		if (!orgId) return;
		updateOrgIdIfNeeded(orgId);

		try {
			const data = await requestConversation(orgId, currentConversationId);
			await handleConversationPayload({ orgId, conversationId: currentConversationId, data });
		} catch {
			// ignore
		}
	}

	function handleGenerationStart() {
		if (!currentConversationId) return;
		ui.setPendingCache(true);
	}

	async function handleConversationPayload({ orgId, conversationId, data }) {
		if (!conversationId || conversationId !== currentConversationId) return;
		updateOrgIdIfNeeded(orgId);
		if (!data) return;

		const metrics = await CC.tokens.computeConversationMetrics(data);
		ui.setConversationMetrics({ totalTokens: metrics.totalTokens, cachedUntil: metrics.cachedUntil });
	}

	let reconcileTimer = null;
	function scheduleUsageReconcile(delayMs) {
		if (reconcileTimer) clearTimeout(reconcileTimer);
		reconcileTimer = setTimeout(() => {
			reconcileTimer = null;
			refreshUsage();
		}, delayMs);
	}

	function handleMessageLimit(messageLimit) {
		const parsed = parseUsageFromMessageLimit(messageLimit);
		applyUsageUpdate(parsed, 'sse');
		// The stream's windows can lag or describe a scoped limit; the usage
		// endpoint is authoritative when it reports anything.
		scheduleUsageReconcile(3000);
	}

	async function handleUrlChange() {
		currentConversationId = getConversationId();

		// Attach immediately if the anchors are already there
		ui.attachUsageLine();
		ui.attachHeader();

		// Attach usage line and header independently - they have different anchor
		// elements and the header anchor doesn't exist on home/new pages
		waitForElement(CC.DOM.CHAT_INPUT, 60000).then((el) => {
			if (el) ui.attachUsageLine();
		});
		waitForElement(CC.DOM.CHAT_HEADER_ANCHOR, 60000).then((el) => {
			if (el) ui.attachHeader();
		});

		// Usage is org-level: restore/refresh on every page, including home/new
		updateOrgIdIfNeeded(await getOrgId());
		if (!usageState) {
			// Cache is only a placeholder so bars don't flash empty; always
			// reconcile with the endpoint so a stale snapshot can't stick.
			const cached = restoreCachedUsage();
			if (cached) {
				applyUsageUpdate(cached, 'cache');
				lastUsageUpdateMs = 0;
			}
			await refreshUsage();
		}

		if (!currentConversationId) {
			ui.setConversationMetrics();
			return;
		}

		await refreshConversation();
	}

	function tick() {
		ui.tick();

		const now = Date.now();
		if (usageResetMs.five_hour && now >= usageResetMs.five_hour && rolloverHandledForResetMs.five_hour !== usageResetMs.five_hour) {
			rolloverHandledForResetMs.five_hour = usageResetMs.five_hour;
			refreshUsage();
		}
		if (usageResetMs.seven_day && now >= usageResetMs.seven_day && rolloverHandledForResetMs.seven_day !== usageResetMs.seven_day) {
			rolloverHandledForResetMs.seven_day = usageResetMs.seven_day;
			refreshUsage();
		}

		const ONE_HOUR_MS = 60 * 60 * 1000;
		const sseAge = now - lastUsageSseMs;
		const anyAge = now - lastUsageUpdateMs;
		if (!document.hidden && sseAge > ONE_HOUR_MS && anyAge > ONE_HOUR_MS) {
			refreshUsage();
		}
	}

	function start() {
		injectStyles();
		ui.initialize();
		CC._ccInternal.onGenerationStart = handleGenerationStart;
		CC._ccInternal.onConversationData = handleConversationPayload;
		CC._ccInternal.onMessageLimit = handleMessageLimit;
		CC._ccInternal.onUrlChange = handleUrlChange;
		CC._ccInternal.onOrgDetected = (orgId) => {
			if (!orgId) return;
			updateOrgIdIfNeeded(orgId);
			CC.storage.set('claude_last_org_id', orgId);
		};

		handleUrlChange();
		setInterval(tick, 1000);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', start, { once: true });
	} else {
		start();
	}
})();