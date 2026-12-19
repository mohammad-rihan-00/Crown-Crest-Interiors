(() => {
    const WHATSAPP_NUMBER = '917981103495';
    const STORAGE_SESSION_KEY = 'cc_ai_chat_session_id';

    const QUICK_PROMPTS = [
        {
            label: '2BHK / 3BHK ballpark',
            message: 'What is the approximate cost for a 2BHK or 3BHK full home interior in Anantapur across Budget, Mid-Range, and Premium packages?'
        },
        {
            label: 'Scope & timelines',
            message: 'What is included in your turnkey scope, BWP/soft-close warranty, and typical completion timeline in Anantapur?'
        }
    ];

    const state = {
        ai: null,
        isAuthenticated: false,
        clientName: '',
        csrfToken: '',
        sessionId: '',
        messages: [],
        turnsUsed: 0,
        sessionMaxTurns: 20,
        maxMessageChars: 800,
        busy: false,
        initialized: false,
        isOpen: false,
        draftFormOpen: false,
        lastEstimate: null,
        capturedLead: null,
        lastGatedPrompt: '',
        pendingDraftTrigger: false,
        requiresAuthPrompt: false
    };

    const dom = {};

    function el(tag, className, textContent) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (textContent !== undefined && textContent !== null) {
            node.textContent = String(textContent);
        }
        return node;
    }

    function sanitizeWhatsAppHref(text) {
        return `https://wa.me/${WHATSAPP_NUMBER}?text=${encodeURIComponent(text)}`;
    }

    function updateAuthSubtitle() {
        if (!dom.subtitle) return;
        dom.subtitle.textContent = state.isAuthenticated
            ? `Signed in${state.clientName ? ` as ${state.clientName}` : ''} • Quotes & drafts unlocked`
            : 'English, తెలుగు & Tenglish • Sign in with Google for estimates';
    }

    async function refreshClientAuthAndCsrf() {
        try {
            const meRes = await fetch('/api/auth/me', { credentials: 'same-origin' });
            if (meRes.ok) {
                const meData = await meRes.json().catch(() => ({}));
                if (meData.authenticated && meData.csrfToken) {
                    state.isAuthenticated = true;
                    state.clientName = meData.client?.name || '';
                    state.csrfToken = meData.csrfToken;
                    updateAuthSubtitle();
                    return state.csrfToken;
                }
            }
        } catch {}

        state.isAuthenticated = false;
        state.clientName = '';
        updateAuthSubtitle();

        try {
            const csrfRes = await fetch('/api/csrf-token?scope=client', { credentials: 'same-origin' });
            if (csrfRes.ok) {
                const csrfData = await csrfRes.json().catch(() => ({}));
                if (csrfData.csrfToken) {
                    state.csrfToken = csrfData.csrfToken;
                    return state.csrfToken;
                }
            }
            if (csrfRes.status === 409) {
                const retryMe = await fetch('/api/auth/me', { credentials: 'same-origin' }).catch(() => null);
                if (retryMe && retryMe.ok) {
                    const retryData = await retryMe.json().catch(() => ({}));
                    if (retryData.authenticated && retryData.csrfToken) {
                        state.isAuthenticated = true;
                        state.clientName = retryData.client?.name || '';
                        state.csrfToken = retryData.csrfToken;
                        updateAuthSubtitle();
                        return state.csrfToken;
                    }
                }
            }
        } catch {}
        return '';
    }

    async function postJsonWithCsrf(url, body, retried = false) {
        if (!state.csrfToken) {
            await refreshClientAuthAndCsrf();
        }
        const res = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json',
                'X-CSRF-Token': state.csrfToken
            },
            body: JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 403 && !retried && data.error === 'Invalid or missing CSRF token.') {
            await refreshClientAuthAndCsrf();
            if (state.csrfToken) {
                return postJsonWithCsrf(url, body, true);
            }
        }
        return { res, data };
    }

    function clearFallbackBanner() {
        if (!dom.fallbackBox) return;
        dom.fallbackBox.classList.add('cc-ai-hidden');
        dom.fallbackBox.replaceChildren();
    }

    function showFallbackBanner(message) {
        if (!dom.fallbackBox) return;
        dom.fallbackBox.replaceChildren();
        dom.fallbackBox.appendChild(el('p', '', message));

        const linksRow = el('div', 'cc-ai-fallback-links');
        const onEstimatePage = window.location.pathname.startsWith('/estimate');
        const estLink = el(
            'a',
            'cc-ai-fallback-btn cc-ai-fallback-btn--secondary',
            onEstimatePage ? 'Use Estimator Below' : 'Open Estimator'
        );
        estLink.href = onEstimatePage ? '#workTypeSection' : '/estimate';
        if (onEstimatePage) {
            estLink.addEventListener('click', () => closeDrawer());
        }
        linksRow.appendChild(estLink);

        const waLink = el('a', 'cc-ai-fallback-btn', 'WhatsApp Studio');
        waLink.href = sanitizeWhatsAppHref(
            'Hello Crown & Crest Interiors, I would like an indicative interior estimate and site visit in Anantapur.'
        );
        waLink.target = '_blank';
        waLink.rel = 'noopener noreferrer';
        linksRow.appendChild(waLink);

        dom.fallbackBox.appendChild(linksRow);
        dom.fallbackBox.classList.remove('cc-ai-hidden');
    }

    function showAuthGateCard(message) {
        state.requiresAuthPrompt = true;
        if (dom.unlockedCard) {
            dom.unlockedCard.classList.add('cc-ai-hidden');
        }
        if (!dom.authCard) return;
        if (dom.authCopy) {
            dom.authCopy.textContent = message || 'Please sign in or sign up with Google to unlock your indicative estimate and quotation draft.';
        }
        dom.authCard.classList.remove('cc-ai-hidden');
    }

    function hideAuthGateCard() {
        if (dom.authCard) {
            dom.authCard.classList.add('cc-ai-hidden');
        }
    }

    function showUnlockedCard(summaryText) {
        if (!dom.unlockedCard) return;
        if (dom.unlockedCopy) {
            dom.unlockedCopy.textContent = summaryText || 'Google Sign-In confirmed. Your quotation tools and draft request are now unlocked.';
        }
        dom.unlockedCard.classList.remove('cc-ai-hidden');
    }

    function hideUnlockedCard() {
        if (dom.unlockedCard) {
            dom.unlockedCard.classList.add('cc-ai-hidden');
        }
    }

    function triggerGoogleAuthFlow() {
        if (window.location.pathname === '/' || window.location.pathname === '/index.html') {
            window.dispatchEvent(new CustomEvent('cc:open-auth-gate'));
        } else {
            window.location.href = '/#quote';
        }
    }

    function updateStatusCounter() {
        if (!dom.turnCounter || !dom.charCounter || !dom.textarea) return;
        const left = Math.max(0, state.sessionMaxTurns - state.turnsUsed);
        dom.turnCounter.textContent = `${left} of ${state.sessionMaxTurns} turns left`;
        const len = dom.textarea.value.length;
        dom.charCounter.textContent = `${len}/${state.maxMessageChars}`;
    }

    function setBusy(nextBusy) {
        state.busy = nextBusy;
        if (dom.sendBtn) {
            dom.sendBtn.disabled = nextBusy || !dom.textarea?.value.trim();
            dom.sendBtn.textContent = nextBusy ? 'Sending...' : 'Send';
        }
        if (dom.textarea) {
            dom.textarea.disabled = nextBusy;
        }
        if (dom.quickChips) {
            dom.quickChips.forEach(btn => {
                btn.disabled = nextBusy;
            });
        }
    }

    function renderEstimateCard(est) {
        if (!est) return null;
        const card = el('div', 'cc-ai-estimate-card');
        card.appendChild(
            el('p', 'cc-ai-estimate-kicker', `${est.categoryLabel || 'Package'} • Indicative Pre-GST`)
        );
        card.appendChild(
            el('p', 'cc-ai-estimate-range', est.formattedRange || `₹${Number(est.approxMin || 0).toLocaleString('en-IN')} – ₹${Number(est.approxMax || 0).toLocaleString('en-IN')}`)
        );
        card.appendChild(
            el('p', 'cc-ai-estimate-meta', `${est.spaceType || ''} • ${est.sqFt || ''} sq.ft • ${est.timelineWindow || ''}`)
        );
        card.appendChild(
            el('p', 'cc-ai-estimate-meta', 'Indicative planning estimate only — final quotation requires laser site audit & owner sign-off.')
        );
        return card;
    }

    function renderDraftBadge(draft) {
        if (!draft || !draft.draftId) return null;
        const badge = el('div', 'cc-ai-draft-badge');
        badge.appendChild(
            el('p', '', `Draft ${draft.draftId} saved (${draft.status || 'PendingApproval'}) for owner approval.`)
        );
        return badge;
    }

    function renderMessages() {
        if (!dom.messagesBox) return;
        dom.messagesBox.replaceChildren();

        if (!state.messages.length) {
            const welcome = el('div', 'cc-ai-msg cc-ai-msg--assistant');
            const meta = el('div', 'cc-ai-msg-meta');
            meta.appendChild(el('span', '', 'Crown & Crest Concierge'));
            meta.appendChild(el('span', '', 'EN / TE'));
            welcome.appendChild(meta);
            welcome.appendChild(
                el(
                    'p',
                    '',
                    state.isAuthenticated
                        ? `Welcome back${state.clientName ? `, ${state.clientName}` : ''}! Ask in English, Telugu, or Tenglish about Budget, Mid-Range, or Premium packages, timelines, or request an owner-reviewed quotation draft.`
                        : 'Welcome to Crown & Crest Interiors, Anantapur. Ask general studio, process, material warranty, or timeline questions freely—and sign in with Google whenever you are ready to unlock your estimate or quotation.'
                )
            );
            dom.messagesBox.appendChild(welcome);
        } else {
            state.messages.forEach(item => {
                const isUser = item.role === 'user';
                const bubble = el(
                    'div',
                    `cc-ai-msg ${isUser ? 'cc-ai-msg--user' : 'cc-ai-msg--assistant'}`
                );
                const meta = el('div', 'cc-ai-msg-meta');
                meta.appendChild(el('span', '', isUser ? 'You' : 'Crown & Crest Concierge'));
                if (!isUser && item.language) {
                    const langLabel = item.language === 'te'
                        ? 'TE'
                        : item.language === 'tenglish'
                            ? 'Tenglish'
                            : 'EN';
                    meta.appendChild(el('span', '', langLabel));
                }
                bubble.appendChild(meta);
                bubble.appendChild(el('p', '', item.content || ''));

                if (!isUser && item.estimate) {
                    const estCard = renderEstimateCard(item.estimate);
                    if (estCard) bubble.appendChild(estCard);
                }
                if (!isUser && item.draft) {
                    const badge = renderDraftBadge(item.draft);
                    if (badge) bubble.appendChild(badge);
                }
                dom.messagesBox.appendChild(bubble);
            });
        }

        if (state.busy) {
            const typingBubble = el('div', 'cc-ai-msg cc-ai-msg--assistant');
            const meta = el('div', 'cc-ai-msg-meta');
            meta.appendChild(el('span', '', 'Concierge'));
            typingBubble.appendChild(meta);
            const dots = el('div', 'cc-ai-typing');
            dots.appendChild(el('span', 'cc-ai-typing-dot'));
            dots.appendChild(el('span', 'cc-ai-typing-dot'));
            dots.appendChild(el('span', 'cc-ai-typing-dot'));
            typingBubble.appendChild(dots);
            dom.messagesBox.appendChild(typingBubble);
        }

        dom.messagesBox.scrollTop = dom.messagesBox.scrollHeight;
    }

    function prefillDraftFormFromContext() {
        if (!dom.draftSpace) return;
        const est = state.lastEstimate;
        const lead = state.capturedLead;
        if (est?.spaceType) dom.draftSpace.value = est.spaceType;
        else if (lead?.spaceType) dom.draftSpace.value = lead.spaceType;

        if (est?.sqFt) dom.draftSqFt.value = String(est.sqFt);
        else if (lead?.sqFt) dom.draftSqFt.value = String(lead.sqFt);

        if (est?.categoryKey) dom.draftTier.value = est.categoryKey;
        else if (lead?.categoryKey) dom.draftTier.value = lead.categoryKey;

        if (state.clientName && !dom.draftName.value) {
            dom.draftName.value = state.clientName;
        } else if (lead?.name && !dom.draftName.value) {
            dom.draftName.value = lead.name;
        }
        if (lead?.location && (!dom.draftLocation.value || dom.draftLocation.value === 'Anantapur')) {
            dom.draftLocation.value = lead.location;
        }
        if (lead?.phone && !dom.draftPhone.value) {
            dom.draftPhone.value = lead.phone;
        }

        const estSpace = document.getElementById('spaceTypeInput')?.value;
        const estSqFt = document.getElementById('sqFtInput')?.value;
        const estLoc = document.getElementById('locationInput')?.value;
        const estPhone = document.getElementById('exactPhoneInput')?.value;
        if (!est && !lead?.spaceType && estSpace) dom.draftSpace.value = estSpace;
        if (!est && !lead?.sqFt && estSqFt) dom.draftSqFt.value = estSqFt;
        if (estLoc && !dom.draftLocation.value) dom.draftLocation.value = estLoc;
        if (estPhone && !dom.draftPhone.value) dom.draftPhone.value = estPhone;
    }

    function toggleDraftForm(forceOpen) {
        const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : !state.draftFormOpen;
        if (nextOpen && !state.isAuthenticated) {
            state.draftFormOpen = false;
            dom.draftPanel?.classList.add('cc-ai-hidden');
            state.pendingDraftTrigger = true;
            showAuthGateCard('Please sign in or sign up with Google to request an owner-reviewed quotation draft.');
            return;
        }
        state.draftFormOpen = nextOpen;
        if (!dom.draftPanel) return;
        if (state.draftFormOpen) {
            prefillDraftFormFromContext();
            dom.draftPanel.classList.remove('cc-ai-hidden');
            dom.draftError?.classList.add('cc-ai-hidden');
            dom.draftName?.focus();
        } else {
            dom.draftPanel.classList.add('cc-ai-hidden');
        }
    }

    async function ensureSessionInitialized({ forceResync = false } = {}) {
        if (!forceResync && state.initialized && state.sessionId) return true;
        clearFallbackBanner();
        try {
            const savedId = state.sessionId || sessionStorage.getItem(STORAGE_SESSION_KEY) || '';
            let { res, data } = await postJsonWithCsrf('/api/chat/session', savedId ? { sessionId: savedId } : {});
            if ((res.status === 403 || res.status === 404) && savedId) {
                sessionStorage.removeItem(STORAGE_SESSION_KEY);
                ({ res, data } = await postJsonWithCsrf('/api/chat/session', {}));
            }
            if (!res.ok || !data.success || !data.session?.sessionId) {
                showFallbackBanner(data.error || 'Chat session could not start right now. You can continue below.');
                return false;
            }
            state.initialized = true;
            state.sessionId = data.session.sessionId;
            state.isAuthenticated = Boolean(data.authenticated);
            state.turnsUsed = Number(data.session.turnCount || 0);
            state.sessionMaxTurns = Number(data.session.sessionMaxTurns || state.ai?.sessionMaxTurns || 20);
            state.capturedLead = data.session.capturedLead || null;
            if (!state.clientName && data.session.capturedLead?.name && state.isAuthenticated) {
                state.clientName = data.session.capturedLead.name;
            }
            state.messages = Array.isArray(data.messages) ? data.messages : [];
            if (data.estimate) {
                state.lastEstimate = data.estimate;
            }
            sessionStorage.setItem(STORAGE_SESSION_KEY, state.sessionId);
            updateAuthSubtitle();
            updateStatusCounter();
            renderMessages();
            if (state.ai && !state.ai.configured) {
                showFallbackBanner('AI responses are paused while configuration completes. You can still open our Estimator or WhatsApp studio.');
            }
            return data;
        } catch {
            showFallbackBanner('Network issue initializing chat. Continue on our instant Estimator or WhatsApp studio.');
            return false;
        }
    }

    let postLoginPromise = null;

    async function handlePostLoginChatUnlock() {
        if (postLoginPromise) return postLoginPromise;
        postLoginPromise = (async () => {
            const prevAuth = state.isAuthenticated;
            await refreshClientAuthAndCsrf();
            if (!state.isAuthenticated) return;
            if (prevAuth && state.unlockedSessionId === state.sessionId && state.sessionId) return;

            hideAuthGateCard();
            const sessionData = await ensureSessionInitialized({ forceResync: true });
            state.unlockedSessionId = state.sessionId || '';
            prefillDraftFormFromContext();

            if (sessionData && sessionData.estimate && (!prevAuth || sessionData.promoted)) {
                state.lastEstimate = sessionData.estimate;
                state.messages.push({
                    role: 'assistant',
                    content: `Signed in${state.clientName ? ` as ${state.clientName}` : ''}. Here is your unlocked indicative pre-GST estimate for the project details you shared:`,
                    language: 'en',
                    estimate: sessionData.estimate
                });
                renderMessages();
            }

            if (state.pendingDraftTrigger) {
                state.pendingDraftTrigger = false;
                toggleDraftForm(true);
                showUnlockedCard('Signed in cleanly. Confirm your details below and submit your owner-reviewed quotation draft.');
            } else if (state.requiresAuthPrompt || state.lastGatedPrompt || sessionData?.estimate) {
                showUnlockedCard(
                    sessionData?.estimate
                        ? 'Your estimate is unlocked above. Click below anytime to request a formal owner-reviewed quotation draft.'
                        : 'Signed in with Google! Click below to unlock your quotation.'
                );
            }
        })();
        try {
            return await postLoginPromise;
        } finally {
            postLoginPromise = null;
        }
    }

    async function handleUnlockButtonClick() {
        hideUnlockedCard();
        if (state.lastEstimate) {
            toggleDraftForm(true);
            return;
        }
        const promptToRun = state.lastGatedPrompt || 'Please share the ballpark indicative cost range across Budget, Mid-Range, and Premium packages for a 2BHK and 3BHK in Anantapur.';
        state.lastGatedPrompt = '';
        await sendChatMessage(promptToRun);
    }

    async function sendChatMessage(rawText) {
        const text = String(rawText || '').trim();
        if (!text || state.busy) return;
        if (text.length > state.maxMessageChars) {
            showFallbackBanner(`Please keep each message under ${state.maxMessageChars} characters.`);
            return;
        }

        clearFallbackBanner();
        hideUnlockedCard();
        const ready = await ensureSessionInitialized();
        if (!ready) return;

        state.messages.push({ role: 'user', content: text });
        if (dom.textarea) {
            dom.textarea.value = '';
        }
        updateStatusCounter();
        setBusy(true);
        renderMessages();

        try {
            const { res, data } = await postJsonWithCsrf('/api/chat/message', {
                sessionId: state.sessionId,
                message: text
            });

            if (res.ok && data.success) {
                state.isAuthenticated = Boolean(data.authenticated);
                if (data.session?.turnCount !== undefined) {
                    state.turnsUsed = Number(data.session.turnCount);
                } else {
                    state.turnsUsed += 1;
                }
                if (data.session?.capturedLead) {
                    state.capturedLead = data.session.capturedLead;
                }
                if (data.estimate) {
                    state.lastEstimate = data.estimate;
                }
                state.messages.push({
                    role: 'assistant',
                    content: data.reply || '',
                    language: data.language || 'en',
                    estimate: data.estimate || null,
                    draft: data.draft || null
                });

                if (data.requiresAuth && !state.isAuthenticated) {
                    state.lastGatedPrompt = text;
                    showAuthGateCard('Sign in or sign up with Google to unlock your indicative estimate and request a quotation draft.');
                } else {
                    hideAuthGateCard();
                }

                updateAuthSubtitle();
                updateStatusCounter();
            } else {
                const msg = data.error || 'AI concierge is temporarily unavailable. Continue on our Estimator or WhatsApp studio.';
                showFallbackBanner(msg);
            }
        } catch {
            showFallbackBanner('Network error contacting Crown & Crest Concierge. Please use our Estimator or WhatsApp studio.');
        } finally {
            setBusy(false);
            renderMessages();
            dom.textarea?.focus();
        }
    }

    async function submitDraftRequest(event) {
        event.preventDefault();
        if (!dom.draftSubmitBtn) return;

        if (!state.isAuthenticated) {
            toggleDraftForm(false);
            state.pendingDraftTrigger = true;
            showAuthGateCard('Please sign in or sign up with Google to request your quotation draft.');
            return;
        }

        const ready = await ensureSessionInitialized();
        if (!ready) return;

        dom.draftError?.classList.add('cc-ai-hidden');
        const sqFt = Number(dom.draftSqFt.value);
        if (!Number.isFinite(sqFt) || sqFt < 200 || sqFt > 15000) {
            dom.draftError.textContent = 'Carpet area must be between 200 and 15,000 sq.ft.';
            dom.draftError.classList.remove('cc-ai-hidden');
            return;
        }

        const origLabel = dom.draftSubmitBtn.textContent;
        dom.draftSubmitBtn.disabled = true;
        dom.draftSubmitBtn.textContent = 'Saving Draft...';

        try {
            const { res, data } = await postJsonWithCsrf('/api/chat/drafts', {
                sessionId: state.sessionId,
                name: dom.draftName.value.trim(),
                phone: dom.draftPhone.value.trim(),
                location: dom.draftLocation.value.trim() || 'Anantapur',
                spaceType: dom.draftSpace.value,
                sqFt,
                categoryKey: dom.draftTier.value,
                notes: dom.draftNotes.value.trim()
            });

            if (res.status === 401 || data.requiresAuth || data.code === 'AUTH_REQUIRED') {
                state.isAuthenticated = false;
                state.clientName = '';
                updateAuthSubtitle();
                await refreshClientAuthAndCsrf();
                toggleDraftForm(false);
                state.pendingDraftTrigger = true;
                showAuthGateCard(data.message || 'Please sign in or sign up with Google to get your quotation.');
                return;
            }

            if (res.ok && data.success && data.draft) {
                const d = data.draft;
                const minText = Number(d.indicativeMin || 0).toLocaleString('en-IN');
                const maxText = Number(d.indicativeMax || 0).toLocaleString('en-IN');
                state.messages.push({
                    role: 'assistant',
                    content: `Saved an owner-reviewed quotation draft for ${d.spaceType} (${d.sqFt} sq.ft) under ${d.categoryLabel}.\nIndicative pre-GST planning range: ₹${minText} – ₹${maxText} (${d.timelineWindow}). Our Anantapur studio owner will review before issuing any final quotation.`,
                    language: 'en',
                    draft: d
                });
                toggleDraftForm(false);
                hideUnlockedCard();
                renderMessages();
            } else if (res.status === 429) {
                showFallbackBanner(data.error || 'Draft request limit reached for this session. Continue on our Estimator or WhatsApp.');
                toggleDraftForm(false);
            } else {
                dom.draftError.textContent = data.error || 'Could not save quotation draft. Please check your details.';
                dom.draftError.classList.remove('cc-ai-hidden');
            }
        } catch {
            dom.draftError.textContent = 'Network error saving quotation draft. Please try again.';
            dom.draftError.classList.remove('cc-ai-hidden');
        } finally {
            dom.draftSubmitBtn.disabled = false;
            dom.draftSubmitBtn.textContent = origLabel;
        }
    }

    function openDrawer() {
        state.isOpen = true;
        dom.drawer?.classList.remove('cc-ai-hidden');
        dom.launcher?.classList.add('cc-ai-hidden');
        ensureSessionInitialized();
        dom.textarea?.focus();
    }

    function closeDrawer() {
        state.isOpen = false;
        dom.drawer?.classList.add('cc-ai-hidden');
        dom.launcher?.classList.remove('cc-ai-hidden');
    }

    async function resetSessionOnLogout() {
        state.isAuthenticated = false;
        state.clientName = '';
        state.csrfToken = '';
        state.sessionId = '';
        state.initialized = false;
        state.messages = [];
        state.turnsUsed = 0;
        state.lastEstimate = null;
        state.capturedLead = null;
        state.lastGatedPrompt = '';
        state.pendingDraftTrigger = false;
        state.requiresAuthPrompt = false;
        sessionStorage.removeItem(STORAGE_SESSION_KEY);
        hideUnlockedCard();
        hideAuthGateCard();
        toggleDraftForm(false);
        await refreshClientAuthAndCsrf();
        renderMessages();
        if (state.isOpen) {
            ensureSessionInitialized();
        }
    }

    function buildDrawerUi() {
        const hasMobileBar = Boolean(document.querySelector('.safe-bottom.fixed'));
        const launcher = el('button', hasMobileBar ? 'cc-ai-launcher cc-ai-launcher--above-bar' : 'cc-ai-launcher');
        launcher.id = 'ccChatLauncher';
        launcher.type = 'button';
        launcher.setAttribute('aria-label', 'Open Crown & Crest Design Concierge');
        launcher.appendChild(el('span', 'cc-ai-launcher-dot'));
        launcher.appendChild(el('span', '', 'Design Concierge'));
        launcher.addEventListener('click', openDrawer);
        dom.launcher = launcher;

        const drawer = el('section', 'cc-ai-drawer cc-ai-hidden');
        drawer.id = 'ccChatDrawer';
        drawer.setAttribute('role', 'dialog');
        drawer.setAttribute('aria-label', 'Crown & Crest AI Design Concierge');
        dom.drawer = drawer;

        // Header
        const header = el('div', 'cc-ai-header');
        const titleWrap = el('div');
        titleWrap.appendChild(el('p', 'cc-ai-eyebrow', 'Crown & Crest • Anantapur'));
        titleWrap.appendChild(el('h2', 'cc-ai-title', 'Design Concierge'));
        const subtitle = el('p', 'cc-ai-subtitle', '');
        dom.subtitle = subtitle;
        updateAuthSubtitle();
        titleWrap.appendChild(subtitle);
        header.appendChild(titleWrap);

        const hdrActions = el('div', 'cc-ai-header-actions');
        const closeBtn = el('button', 'cc-ai-icon-btn', 'Close');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', 'Close Design Concierge');
        closeBtn.addEventListener('click', closeDrawer);
        hdrActions.appendChild(closeBtn);
        header.appendChild(hdrActions);
        drawer.appendChild(header);

        // Pre-GST disclaimer
        drawer.appendChild(
            el(
                'div',
                'cc-ai-disclaimer',
                'Indicative pre-GST estimates only. Final pricing requires on-site laser measurement & owner review.'
            )
        );

        // Quick-start prompt chips
        const quickbar = el('div', 'cc-ai-quickbar');
        dom.quickChips = [];
        QUICK_PROMPTS.forEach(item => {
            const chip = el('button', 'cc-ai-chip', item.label);
            chip.type = 'button';
            chip.addEventListener('click', () => sendChatMessage(item.message));
            quickbar.appendChild(chip);
            dom.quickChips.push(chip);
        });
        const draftChip = el('button', 'cc-ai-chip cc-ai-chip--accent', 'Request quote draft');
        draftChip.id = 'ccChatRequestDraftBtn';
        draftChip.type = 'button';
        draftChip.addEventListener('click', () => toggleDraftForm());
        quickbar.appendChild(draftChip);
        dom.quickChips.push(draftChip);
        drawer.appendChild(quickbar);

        // Messages
        const messagesBox = el('div', 'cc-ai-messages');
        dom.messagesBox = messagesBox;
        drawer.appendChild(messagesBox);

        // Inline Google Sign-In Gate Card (hidden unless pricing/draft requires auth)
        const authCard = el('div', 'cc-ai-auth-card cc-ai-hidden');
        authCard.id = 'ccChatAuthCard';
        authCard.appendChild(el('p', 'cc-ai-eyebrow', 'Sign In to Unlock Pricing'));
        authCard.appendChild(el('h3', 'cc-ai-auth-title', 'Unlock Estimates & Quotations'));
        const authCopy = el(
            'p',
            'cc-ai-auth-copy',
            'Please sign in or sign up with Google to get your indicative estimate or quotation draft.'
        );
        dom.authCopy = authCopy;
        authCard.appendChild(authCopy);
        const authActions = el('div', 'cc-ai-auth-actions');
        const googleBtn = el('button', 'cc-ai-primary-btn', 'Sign in / Sign up with Google');
        googleBtn.id = 'ccChatGoogleAuthBtn';
        googleBtn.type = 'button';
        googleBtn.addEventListener('click', triggerGoogleAuthFlow);
        authActions.appendChild(googleBtn);
        authCard.appendChild(authActions);
        dom.authCard = authCard;
        drawer.appendChild(authCard);

        // Post-Login Unlocked Quotation Card (hidden until Google Sign-In completes)
        const unlockedCard = el('div', 'cc-ai-unlocked-card cc-ai-hidden');
        unlockedCard.id = 'ccChatUnlockedCard';
        unlockedCard.appendChild(el('p', 'cc-ai-eyebrow', 'Quotation Access Unlocked'));
        const unlockedCopy = el(
            'p',
            'cc-ai-auth-copy',
            'Signed in with Google! Click below to unlock your quotation.'
        );
        dom.unlockedCopy = unlockedCopy;
        unlockedCard.appendChild(unlockedCopy);
        const unlockedActions = el('div', 'cc-ai-auth-actions');
        const unlockBtn = el('button', 'cc-ai-primary-btn', 'Unlock My Quotation');
        unlockBtn.id = 'ccChatUnlockQuoteBtn';
        unlockBtn.type = 'button';
        unlockBtn.addEventListener('click', handleUnlockButtonClick);
        unlockedActions.appendChild(unlockBtn);
        unlockedCard.appendChild(unlockedActions);
        dom.unlockedCard = unlockedCard;
        drawer.appendChild(unlockedCard);

        // Fallback banner (hidden initially)
        const fallbackBox = el('div', 'cc-ai-fallback cc-ai-hidden');
        dom.fallbackBox = fallbackBox;
        drawer.appendChild(fallbackBox);

        // Owner-reviewed quote draft mini-form (hidden initially)
        const draftPanel = el('form', 'cc-ai-draft-panel cc-ai-hidden');
        dom.draftPanel = draftPanel;
        draftPanel.addEventListener('submit', submitDraftRequest);

        draftPanel.appendChild(
            el('p', 'cc-ai-eyebrow', 'Request Owner-Reviewed Quotation Draft')
        );

        const row1 = el('div', 'cc-ai-draft-grid');
        const colSpace = el('div');
        colSpace.appendChild(el('label', 'cc-ai-field-label', 'Space Type'));
        const spaceSel = el('select', 'cc-ai-input');
        ['2 BHK Flat', '3 BHK Flat', '1 BHK Flat', '4 BHK / Villa', 'Commercial / Office'].forEach(optText => {
            const opt = el('option', '', optText);
            opt.value = optText;
            spaceSel.appendChild(opt);
        });
        dom.draftSpace = spaceSel;
        colSpace.appendChild(spaceSel);

        const colSqFt = el('div');
        colSqFt.appendChild(el('label', 'cc-ai-field-label', 'Carpet Sq.Ft'));
        const sqFtInput = el('input', 'cc-ai-input');
        sqFtInput.type = 'number';
        sqFtInput.min = '200';
        sqFtInput.max = '15000';
        sqFtInput.value = '1200';
        dom.draftSqFt = sqFtInput;
        colSqFt.appendChild(sqFtInput);
        row1.appendChild(colSpace);
        row1.appendChild(colSqFt);
        draftPanel.appendChild(row1);

        const row2 = el('div', 'cc-ai-draft-grid');
        const colTier = el('div');
        colTier.appendChild(el('label', 'cc-ai-field-label', 'Package Tier'));
        const tierSel = el('select', 'cc-ai-input');
        [
            { value: 'budget', label: 'Budget (Essential)' },
            { value: 'mid', label: 'Mid-Range (Signature)' },
            { value: 'premium', label: 'Premium (Prestige)' }
        ].forEach(optData => {
            const opt = el('option', '', optData.label);
            opt.value = optData.value;
            tierSel.appendChild(opt);
        });
        tierSel.value = 'mid';
        dom.draftTier = tierSel;
        colTier.appendChild(tierSel);

        const colLoc = el('div');
        colLoc.appendChild(el('label', 'cc-ai-field-label', 'Locality / City'));
        const locInput = el('input', 'cc-ai-input');
        locInput.type = 'text';
        locInput.value = 'Anantapur';
        locInput.maxLength = 100;
        dom.draftLocation = locInput;
        colLoc.appendChild(locInput);
        row2.appendChild(colTier);
        row2.appendChild(colLoc);
        draftPanel.appendChild(row2);

        const row3 = el('div', 'cc-ai-draft-grid');
        const colName = el('div');
        colName.appendChild(el('label', 'cc-ai-field-label', 'Your Name'));
        const nameInput = el('input', 'cc-ai-input');
        nameInput.type = 'text';
        nameInput.placeholder = 'Optional or full name';
        nameInput.maxLength = 80;
        dom.draftName = nameInput;
        colName.appendChild(nameInput);

        const colPhone = el('div');
        colPhone.appendChild(el('label', 'cc-ai-field-label', 'WhatsApp / Phone'));
        const phoneInput = el('input', 'cc-ai-input');
        phoneInput.type = 'tel';
        phoneInput.placeholder = '10-digit number';
        phoneInput.maxLength = 20;
        dom.draftPhone = phoneInput;
        colPhone.appendChild(phoneInput);
        row3.appendChild(colName);
        row3.appendChild(colPhone);
        draftPanel.appendChild(row3);

        const notesCol = el('div');
        notesCol.appendChild(el('label', 'cc-ai-field-label', 'Key Rooms / Notes (Optional)'));
        const notesInput = el('input', 'cc-ai-input');
        notesInput.type = 'text';
        notesInput.placeholder = 'e.g., Modular kitchen + 2 wardrobes + TV unit';
        notesInput.maxLength = 300;
        dom.draftNotes = notesInput;
        notesCol.appendChild(notesInput);
        draftPanel.appendChild(notesCol);

        const draftErr = el('p', 'cc-ai-fallback cc-ai-hidden');
        dom.draftError = draftErr;
        draftPanel.appendChild(draftErr);

        const draftActions = el('div', 'cc-ai-draft-actions');
        const cancelDraftBtn = el('button', 'cc-ai-secondary-btn', 'Cancel');
        cancelDraftBtn.type = 'button';
        cancelDraftBtn.addEventListener('click', () => toggleDraftForm(false));
        const submitDraftBtn = el('button', 'cc-ai-primary-btn', 'Submit Draft for Owner Review');
        submitDraftBtn.type = 'submit';
        dom.draftSubmitBtn = submitDraftBtn;
        draftActions.appendChild(cancelDraftBtn);
        draftActions.appendChild(submitDraftBtn);
        draftPanel.appendChild(draftActions);
        drawer.appendChild(draftPanel);

        // Composer
        const composer = el('form', 'cc-ai-composer');
        composer.addEventListener('submit', (e) => {
            e.preventDefault();
            sendChatMessage(dom.textarea.value);
        });

        const composerRow = el('div', 'cc-ai-composer-row');
        const textarea = el('textarea', 'cc-ai-textarea');
        textarea.rows = 2;
        textarea.maxLength = state.maxMessageChars;
        textarea.placeholder = 'Ask about scope, timelines, or sign in for estimates...';
        textarea.setAttribute('aria-label', 'Ask Crown & Crest Design Concierge');
        textarea.addEventListener('input', () => {
            updateStatusCounter();
            if (dom.sendBtn && !state.busy) {
                dom.sendBtn.disabled = !textarea.value.trim();
            }
        });
        textarea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendChatMessage(textarea.value);
            }
        });
        dom.textarea = textarea;

        const sendBtn = el('button', 'cc-ai-primary-btn', 'Send');
        sendBtn.type = 'submit';
        sendBtn.disabled = true;
        dom.sendBtn = sendBtn;

        composerRow.appendChild(textarea);
        composerRow.appendChild(sendBtn);
        composer.appendChild(composerRow);

        const statusRow = el('div', 'cc-ai-status-row');
        const turnCounter = el('span', '', `${state.sessionMaxTurns} of ${state.sessionMaxTurns} turns left`);
        const charCounter = el('span', '', `0/${state.maxMessageChars}`);
        dom.turnCounter = turnCounter;
        dom.charCounter = charCounter;
        statusRow.appendChild(turnCounter);
        statusRow.appendChild(charCounter);
        composer.appendChild(statusRow);
        drawer.appendChild(composer);

        document.body.appendChild(launcher);
        document.body.appendChild(drawer);

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && state.isOpen) {
                closeDrawer();
            }
        });

        window.addEventListener('cc:client-authenticated', () => {
            handlePostLoginChatUnlock();
        });

        if (typeof BroadcastChannel === 'function') {
            const ch = new BroadcastChannel('cc_auth_sync');
            ch.addEventListener('message', (event) => {
                if (event.data?.scope !== 'client') return;
                if (event.data?.action === 'login') {
                    handlePostLoginChatUnlock();
                } else if (event.data?.action === 'logout') {
                    resetSessionOnLogout();
                }
            });
        }

        window.addEventListener('pageshow', (event) => {
            if (event.persisted) {
                state.csrfToken = '';
                refreshClientAuthAndCsrf();
            }
        });

        renderMessages();
        updateStatusCounter();
    }

    async function bootstrap() {
        try {
            const res = await fetch('/api/chat/status', { credentials: 'same-origin' });
            if (!res.ok) return;
            const data = await res.json().catch(() => ({}));
            if (!data?.success || !data?.ai?.enabled) {
                return;
            }
            await refreshClientAuthAndCsrf();
            if (window.location.pathname.startsWith('/estimate') && !state.isAuthenticated) {
                return;
            }
            state.ai = data.ai;
            state.sessionMaxTurns = Number(data.ai.sessionMaxTurns || 20);
            state.maxMessageChars = Number(data.ai.maxMessageChars || 800);
            buildDrawerUi();
        } catch {}
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootstrap);
    } else {
        bootstrap();
    }
})();
