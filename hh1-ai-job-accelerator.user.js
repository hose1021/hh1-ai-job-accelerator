// ==UserScript==
// @name         HH1 AI Job Accelerator
// @namespace    mikail.hh1.ai
// @version      2.5.0
// @description  AI-оценка вакансий, фильтрация, персональные письма, быстрый отклик, история и красные флаги
// @match        https://*.hh1.az/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      opencode.ai
// @connect      api.hh.ru
// @connect      baku.hh1.az
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const CONFIG = {
        apiUrl: 'https://opencode.ai/zen/go/v1/chat/completions',
        model: 'deepseek-v4-flash',
        minApplyScore: 75,
        minReviewScore: 58,
        searchConcurrency: 2,
        autoHideSkipped: true,
        maxDescriptionChars: 12000,
        storage: {
            apiKey: 'hh1_ai_api_key',
            records: 'hh1_ai_records',
            settings: 'hh1_ai_settings',
            profile: 'hh1_ai_profile',
            resumeDraft: 'hh1_ai_resume_draft'
        }
    };

    const PROFILE = `
Кандидат: Микаил Гусейнов.
Целевая роль: Senior Software Engineer / Senior PHP Laravel Backend Developer.
Опыт: более 8 лет коммерческой backend-разработки.

Основной стек:
PHP 8+, Laravel, REST API, MySQL, PostgreSQL, Redis, Docker, Git, CI/CD.

Дополнительный опыт:
Kubernetes, AWS, микросервисы, высоконагруженные системы,
оптимизация SQL и производительности, интеграции с внешними сервисами.

Dukascopy Bank SA:
- backend-сервисы для банковских и fintech-систем;
- высоконагруженные REST API;
- PHP и Laravel;
- внутренние и внешние интеграции;
- стабильность, безопасность и производительность production-систем.

Seopa Ltd:
- разработка микросервисных приложений;
- оптимизация SQL-запросов и баз данных;
- повышение стабильности и производительности backend-систем.

Английский: B2.

Предпочтения:
- удалённая работа;
- международные компании;
- Backend, PHP, Laravel, Platform или близкие позиции.

Не подходят:
- Junior и Intern;
- основной стек без PHP/backend;
- только офис в Азербайджане;
- вакансии, где PHP является второстепенным компонентом.

Запрещено придумывать опыт, технологии, обязанности, достижения и цифры.
`;

    const HARD_RED_FLAGS = [
        { regex: /\b(junior|intern|стаж[её]р|младший)\b/i, label: 'Junior или Intern' },
        { regex: /(только|исключительно).{0,25}(офис|office).{0,35}(азербайджан|баку|baku)/i, label: 'Только офис в Азербайджане' },
        { regex: /(неоплачиваем|unpaid).{0,25}(тест|test|стажиров)/i, label: 'Неоплачиваемое тестовое или стажировка' },
        { regex: /\b(sales|продаж|account manager|recruiter|hr manager)\b/i, label: 'Вакансия не относится к backend-разработке' }
    ];

    const SOFT_RED_FLAGS = [
        { regex: /(стрессоустойчив|многозадачност|24\/7|ненормирован)/i, label: 'Размытые требования к нагрузке' },
        { regex: /(тестовое задание|technical assignment).{0,80}(3|4|5|6|7).{0,15}(дн|day)/i, label: 'Крупное тестовое задание' },
        { regex: /(аутстафф|outstaff|staff augmentation)/i, label: 'Аутстаффинг' },
        { regex: /(релокац|relocation).{0,30}(обязател|required)/i, label: 'Обязательная релокация' },
        { regex: /(зарплат|salary).{0,60}(по итогам|договор|не указ)/i, label: 'Неясная зарплата' }
    ];

    const QUICK_SKIP_PATTERNS = HARD_RED_FLAGS.slice(0, 3);

    const qs = (selector, root = document) => root.querySelector(selector);
    const qsa = (selector, root = document) => Array.from(root.querySelectorAll(selector));
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    function vacancyIdFromUrl(url) {
        return String(url || '').match(/\/vacancy\/(\d+)/)?.[1] || '';
    }

    function currentVacancyId() {
        return vacancyIdFromUrl(location.href);
    }

    function isVacancyPage() {
        return /^\/vacancy\/\d+/.test(location.pathname);
    }

    function isSearchPage() {
        return /\/search\/vacancy/.test(location.pathname) || /\/vacancies/.test(location.pathname);
    }

    function isResumePage() {
        return /^\/resume\/[\w-]+/.test(location.pathname);
    }

    function isConversationPage() {
        return /^\/chat\/\d+/.test(location.pathname);
    }

    function getSettings() {
        return {
            minApplyScore: CONFIG.minApplyScore,
            minReviewScore: CONFIG.minReviewScore,
            autoHideSkipped: CONFIG.autoHideSkipped,
            ...GM_getValue(CONFIG.storage.settings, {})
        };
    }

    function getRecords() {
        return GM_getValue(CONFIG.storage.records, {});
    }

    function saveRecords(records) {
        GM_setValue(CONFIG.storage.records, records);
    }

    function getRecord(id) {
        return getRecords()[id] || null;
    }

    function saveRecord(id, patch) {
        const records = getRecords();
        records[id] = {
            ...(records[id] || {}),
            ...patch,
            vacancyId: id,
            updatedAt: new Date().toISOString()
        };
        saveRecords(records);
        return records[id];
    }

    const RETRYABLE_STATUS = [408, 429, 500, 502, 503, 504];

    function retryDelayMs(base, attempt, response) {
        const retryAfter = response?.getResponseHeader?.('Retry-After');
        if (retryAfter && !Number.isNaN(Number(retryAfter))) {
            return Math.max(0, Number(retryAfter)) * 1000;
        }
        return base * Math.pow(2, attempt) + Math.random() * 250;
    }

    function apiRequest({ method = 'GET', url, headers = {}, data, timeout = 90000, service = '', retries = 2 }) {
        return new Promise((resolve, reject) => {
            function attempt(remaining) {
                GM_xmlhttpRequest({
                    method,
                    url,
                    headers,
                    data,
                    timeout,
                    onload(response) {
                        let body = response.responseText;
                        try { body = JSON.parse(body); } catch {}
                        if (response.status < 200 || response.status >= 300) {
                            const source = service || (url.includes('api.hh.ru') ? 'HH API' : url.includes('opencode.ai') ? 'OpenCode Go' : 'API');
                            const details = [
                                body?.error?.message,
                                body?.description,
                                body?.message,
                                Array.isArray(body?.errors)
                                    ? body.errors.map(item => item?.value || item?.reason || item?.type).filter(Boolean).join(', ')
                                    : ''
                            ].find(Boolean);
                            const hint = response.status === 403 && source === 'OpenCode Go'
                                ? ' Проверьте активную подписку Go и заново сохраните API-ключ.'
                                : '';
                            if (remaining > 0 && RETRYABLE_STATUS.includes(response.status)) {
                                const delay = retryDelayMs(900, retries - remaining, response);
                                setTimeout(() => attempt(remaining - 1), delay);
                                return;
                            }
                            reject(new Error(`${source}: HTTP ${response.status}${details ? ` — ${details}` : ''}.${hint}`));
                            return;
                        }
                        resolve(body);
                    },
                    onerror() {
                        if (remaining > 0) {
                            setTimeout(() => attempt(remaining - 1), retryDelayMs(900, retries - remaining));
                            return;
                        }
                        reject(new Error(`${service || 'API'}: сетевая ошибка`));
                    },
                    ontimeout() {
                        if (remaining > 0) {
                            setTimeout(() => attempt(remaining - 1), retryDelayMs(900, retries - remaining));
                            return;
                        }
                        reject(new Error(`${service || 'API'}: превышено время ожидания`));
                    }
                });
            }
            attempt(retries);
        });
    }

    async function fetchVacancy(id) {
        try {
            const data = await apiRequest({
                url: `https://api.hh.ru/vacancies/${id}`,
                headers: { 'HH-User-Agent': 'HH1AIJobAccelerator/2.0 (hose1021@users.noreply.github.com)' },
                service: 'HH API'
            });
            return normalizeApiVacancy(data);
        } catch (apiError) {
            if (isVacancyPage() && currentVacancyId() === id) {
                const vacancy = extractVacancyFromDom();
                if (vacancy.title && vacancy.description) return vacancy;
            }

            try {
                return await fetchVacancyFromPage(id);
            } catch (pageError) {
                throw new Error(`${apiError.message} Резервное чтение hh1.az: ${pageError.message}`);
            }
        }
    }

    function siteBase() {
        return location.origin;
    }

    async function fetchVacancyFromPage(id) {
        const html = await apiRequest({
            url: `${siteBase()}/vacancy/${id}`,
            headers: { Accept: 'text/html' },
            service: 'hh1.az'
        });
        const root = new DOMParser().parseFromString(String(html), 'text/html');
        const vacancy = extractVacancyFromRoot(root, id, `${siteBase()}/vacancy/${id}`);
        if (!vacancy.title || !vacancy.description) {
            throw new Error('страница не содержит название или описание вакансии');
        }
        return vacancy;
    }

    function htmlToText(html) {
        const container = document.createElement('div');
        container.innerHTML = html || '';
        return container.textContent?.replace(/\s+/g, ' ').trim() || '';
    }

    function normalizeApiVacancy(vacancy) {
        return {
            id: String(vacancy.id),
            url: vacancy.alternate_url || `${siteBase()}/vacancy/${vacancy.id}`,
            title: vacancy.name || '',
            company: vacancy.employer?.name || '',
            area: vacancy.area?.name || '',
            schedule: vacancy.schedule?.name || '',
            employment: vacancy.employment?.name || '',
            experience: vacancy.experience?.name || '',
            salary: formatSalary(vacancy.salary),
            description: htmlToText(vacancy.description),
            keySkills: (vacancy.key_skills || []).map(skill => skill.name)
        };
    }

    function formatSalary(salary) {
        if (!salary) return '';
        return [salary.from ? `от ${salary.from}` : '', salary.to ? `до ${salary.to}` : '', salary.currency || '']
            .filter(Boolean)
            .join(' ');
    }

    function firstText(selectors, root = document) {
        for (const selector of selectors) {
            const value = qs(selector, root)?.textContent?.trim();
            if (value) return value;
        }
        return '';
    }

    function extractVacancyFromDom() {
        return extractVacancyFromRoot(document, currentVacancyId(), location.href);
    }

    function extractVacancyFromRoot(root, id, url) {
        return {
            id: String(id),
            url,
            title: firstText(['[data-qa="vacancy-title"]', 'h1'], root),
            company: firstText(['[data-qa="vacancy-company-name"]'], root),
            area: firstText(['[data-qa="vacancy-view-location"]', '[data-qa="vacancy-view-raw-address"]'], root),
            schedule: '',
            employment: '',
            experience: firstText(['[data-qa="vacancy-experience"]'], root),
            salary: firstText(['[data-qa="vacancy-salary"]'], root),
            description: firstText(['[data-qa="vacancy-description"]', '.vacancy-description'], root),
            keySkills: qsa('[data-qa="skills-element"]', root).map(el => el.textContent.trim())
        };
    }

    function detectRedFlags(vacancy) {
        const text = [vacancy.title, vacancy.area, vacancy.schedule, vacancy.employment, vacancy.description].join('\n');
        return {
            hard: HARD_RED_FLAGS.filter(x => x.regex.test(text)).map(x => x.label),
            soft: SOFT_RED_FLAGS.filter(x => x.regex.test(text)).map(x => x.label)
        };
    }

    function quickSkipReasons(text) {
        return QUICK_SKIP_PATTERNS.filter(x => x.regex.test(text)).map(x => x.label);
    }

    function cardText(item) {
        return (item.card.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 1500);
    }

    function cardInfo(item) {
        const title = qs('[data-qa="serp-item__title"]', item.card)?.textContent?.trim()
            || item.link?.textContent?.trim() || item.id;
        const company = qs('[data-qa="vacancy-serp__vacancy-employer"],.vacancy-serp__vacancy-employer', item.card)?.textContent?.trim() || '';
        return { title, company };
    }

    function determineTemplate(vacancy) {
        const text = `${vacancy.title} ${vacancy.description}`.toLowerCase();
        if (/fintech|bank|payment|бан|плат[её]ж/.test(text)) return 'fintech';
        if (/high.?load|высоконагруж|performance|масштабируем/.test(text)) return 'highload';
        if (/microservice|микросервис|distributed/.test(text)) return 'microservices';
        if (/full.?stack|react|vue|next\.js|frontend/.test(text)) return 'fullstack';
        return 'laravel';
    }

    function getProfile() {
        return GM_getValue(CONFIG.storage.profile, '') || PROFILE;
    }

    function extractResumeProfile() {
        const text = el => el?.textContent?.replace(/\s+/g, ' ').trim() || '';
        const collect = selectors => qsa(selectors).map(text).filter(Boolean);

        const position = text(qs('[data-qa="resume-block-title-position"]'));
        const salary = text(qs('[data-qa="resume-block-salary"]'));

        const experience = qsa('[data-qa="resume-block-experience-item"]').map(item => {
            const position = text(qs('[data-qa="resume-block-experience-position"]', item));
            const company = text(qs('[data-qa="resume-block-experience-company"]', item));
            const period = text(qs('[data-qa="resume-block-experience-period"]', item));
            const description = text(qs('[data-qa="resume-block-experience-description"]', item));
            return [company, period, position, description].filter(Boolean).join('\n  - ');
        }).filter(Boolean);

        const skills = collect('[data-qa="skills-element"]');
        const languages = collect('[data-qa="resume-block-language"] li, [data-qa="resume-block-language"] .bloko-tag');
        const about = text(qs('[data-qa="resume-block-about"]'));
        const education = collect('[data-qa="resume-block-education-organization"], [data-qa="resume-block-education"] .bloko-text');

        const parts = [];
        if (position) parts.push(`Целевая роль: ${position}`);
        if (salary) parts.push(`Зарплатные ожидания: ${salary}`);
        if (about) parts.push(`О себе: ${about}`);
        if (experience.length) parts.push(`Опыт работы:\n${experience.map(x => `- ${x}`).join('\n')}`);
        if (skills.length) parts.push(`Навыки: ${skills.join(', ')}`);
        if (languages.length) parts.push(`Языки: ${languages.join(', ')}`);
        if (education.length) parts.push(`Образование: ${education.join('; ')}`);

        let profile = parts.join('\n\n');
        if (!position || profile.length < 100) {
            const fallback = collect('[data-qa="resume"], main, .resume-block__main');
            if (fallback.length) {
                profile = `Кандидат: профиль загружен из резюме.\n\n${fallback.join('\n').slice(0, 6000)}`;
            } else {
                throw new Error('Не удалось распознать резюме. Убедитесь, что вы открыли страницу своего резюме.');
            }
        }

        return `${profile}\n\nЗапрещено придумывать опыт, технологии, обязанности, достижения и цифры.`;
    }

    function handleProfileButton() {
        if (isResumePage()) {
            try {
                const profile = extractResumeProfile();
                GM_setValue(CONFIG.storage.profile, profile);
                notify('Профиль из резюме сохранён и будет использоваться при анализе.');
            } catch (error) {
                notify(error.message, true);
            }
            return;
        }

        if (confirm('Сбросить сохранённый профиль из резюме и вернуться к шаблонному?')) {
            GM_setValue(CONFIG.storage.profile, '');
            qs('#hh1-ai-profile-btn').textContent = 'Профиль: шаблон';
            notify('Используется шаблонный профиль.');
        }
    }

    function cleanJson(text) {
        return String(text || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '');
    }

    async function analyzeVacancy(vacancy, mode = 'full') {
        const apiKey = getApiKey();
        const flags = detectRedFlags(vacancy);
        const template = determineTemplate(vacancy);

        const body = await apiRequest({
            method: 'POST',
            url: CONFIG.apiUrl,
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            service: 'OpenCode Go',
            data: JSON.stringify({
                model: CONFIG.model,
                messages: [
                    { role: 'system', content: buildSystemPrompt(mode, template) },
                    {
                        role: 'user',
                        content: JSON.stringify({
                            vacancy: { ...vacancy, description: vacancy.description.slice(0, CONFIG.maxDescriptionChars) },
                            detectedRedFlags: flags,
                            candidateProfile: getProfile()
                        })
                    }
                ],
                temperature: 0.15,
                thinking: { type: 'disabled' },
                max_tokens: mode === 'card' ? 1200 : 2400,
                stream: false
            })
        });

        const choice = body?.choices?.[0];
        const rawContent = choice?.message?.content;
        const content = typeof rawContent === 'string'
            ? rawContent
            : Array.isArray(rawContent)
                ? rawContent.map(part => part?.text || part?.content || '').join('')
                : '';

        if (!content.trim()) {
            const finishReason = choice?.finish_reason ? ` Причина завершения: ${choice.finish_reason}.` : '';
            throw new Error(`Модель не вернула финальный JSON-ответ.${finishReason} Повторите анализ.`);
        }

        let result;
        try {
            result = JSON.parse(cleanJson(content));
        } catch (parseError) {
            throw new Error(`Модель вернула невалидный JSON (${content.length} символов). Повторите анализ.`);
        }
        result.template = template;
        result.redFlags = result.redFlags || [...flags.hard, ...flags.soft];
        return result;
    }

    function buildChatSystemPrompt() {
        return `
Ты отвечаешь в чате на hh1.az от имени кандидата Микаила Гусейнова, Senior PHP/Laravel backend-разработчика.
Прочитай историю переписки и сформулируй ответ работодателю.
Правила:
- 2-4 предложения, максимум 60 слов;
- только текст, без markdown, списков и форматирования;
- отвечай по существу последнего вопроса собеседника;
- вежливо, уверенно, без воды;
- не выдумывай факты, не указанные в профиле;
- не упоминай телефон, email и ссылки;
- не сообщай, что ты ИИ.
Верни только сам текст ответа.
`;
    }

    function buildResumeImprovementPrompt() {
        return `
Ты Senior Tech Recruiter и карьерный редактор резюме для международных IT-компаний.
Улучши резюме кандидата под Senior Software Engineer / Senior PHP Laravel Backend Developer.

Правила:
- используй только факты из исходного резюме;
- не придумывай технологии, достижения, цифры, обязанности и уровень языка;
- усиливай формулировки через результат, масштаб, надёжность, производительность и архитектуру, только если это подтверждено исходным текстом;
- убирай общие фразы, повторы и нерелевантные детали;
- используй ATS-ключевые слова естественно;
- пиши на русском, кратко и профессионально;
- если для сильной формулировки не хватает измеримого факта, добавь его в missingFacts как вопрос кандидату, но не вставляй в итоговый текст.

Верни только валидный JSON без Markdown:
{
  "score": 0,
  "criticalIssues": ["Проблема"],
  "recommendedTitle": "Заголовок резюме",
  "about": "Улучшенный блок О себе",
  "skills": ["Навык"],
  "experience": [
    {
      "company": "Компания",
      "position": "Должность",
      "description": "Улучшенное описание опыта"
    }
  ],
  "missingFacts": ["Короткий вопрос кандидату"],
  "priorities": ["Что исправить в первую очередь"]
}
`;
    }

    async function improveResume() {
        const button = qs('#hh1-ai-improve-resume');
        if (button?.disabled) return;

        button.disabled = true;
        button.textContent = 'AI анализирует…';
        try {
            const profile = extractResumeProfile();
            GM_setValue(CONFIG.storage.profile, profile);
            const body = await apiRequest({
                method: 'POST',
                url: CONFIG.apiUrl,
                headers: {
                    Authorization: `Bearer ${getApiKey()}`,
                    'Content-Type': 'application/json'
                },
                service: 'OpenCode Go',
                data: JSON.stringify({
                    model: CONFIG.model,
                    messages: [
                        { role: 'system', content: buildResumeImprovementPrompt() },
                        { role: 'user', content: profile }
                    ],
                    temperature: 0.2,
                    thinking: { type: 'disabled' },
                    max_tokens: 3200,
                    stream: false
                })
            });

            const rawContent = body?.choices?.[0]?.message?.content;
            const content = typeof rawContent === 'string'
                ? rawContent
                : Array.isArray(rawContent)
                    ? rawContent.map(part => part?.text || part?.content || '').join('')
                    : '';
            if (!content.trim()) throw new Error('Модель не вернула рекомендации');

            let result;
            try {
                result = JSON.parse(cleanJson(content));
            } catch (parseError) {
                throw new Error('Модель вернула невалидный JSON. Повторите анализ.');
            }
            GM_setValue(CONFIG.storage.resumeDraft, result);
            showResumeImprovement(result);
        } catch (error) {
            notify(`Ошибка: ${error.message}`, true);
        } finally {
            button.disabled = false;
            button.textContent = 'AI: улучшить резюме';
        }
    }

    function showResumeImprovement(result) {
        qs('#hh1-ai-resume-review')?.remove();
        const experience = Array.isArray(result.experience) ? result.experience : [];
        const improvedText = [
            result.recommendedTitle ? `ЗАГОЛОВОК\n${result.recommendedTitle}` : '',
            result.about ? `О СЕБЕ\n${result.about}` : '',
            result.skills?.length ? `НАВЫКИ\n${result.skills.join(', ')}` : '',
            ...experience.map(item => [
                [item.company, item.position].filter(Boolean).join(' — '),
                item.description || ''
            ].filter(Boolean).join('\n'))
        ].filter(Boolean).join('\n\n');

        const container = document.createElement('section');
        container.id = 'hh1-ai-resume-review';
        container.innerHTML = `
            <div class="hh1-ai-row">
                <h2>Улучшение резюме · ${Number(result.score) || 0}/100</h2>
                <button id="hh1-ai-resume-close" class="hh1-ai-btn" type="button">Закрыть</button>
            </div>
            <h3>Критические проблемы</h3>
            <ul class="hh1-ai-list">${(result.criticalIssues || []).map(item => `<li>${escapeHtml(item)}</li>`).join('') || '<li>Не обнаружено</li>'}</ul>
            <h3>Приоритеты</h3>
            <ul class="hh1-ai-list">${(result.priorities || []).map(item => `<li>${escapeHtml(item)}</li>`).join('') || '<li>Не обнаружено</li>'}</ul>
            <h3>Уточнить перед публикацией</h3>
            <ul class="hh1-ai-list">${(result.missingFacts || []).map(item => `<li>${escapeHtml(item)}</li>`).join('') || '<li>Дополнительные факты не требуются</li>'}</ul>
            <label for="hh1-ai-resume-text"><strong>Готовые формулировки</strong></label>
            <textarea id="hh1-ai-resume-text" class="hh1-ai-letter">${escapeHtml(improvedText)}</textarea>
            <div class="hh1-ai-actions">
                <button id="hh1-ai-resume-copy" class="hh1-ai-btn primary" type="button">Копировать</button>
                <button id="hh1-ai-resume-apply" class="hh1-ai-btn primary" type="button">Заполнить редактор</button>
            </div>
        `;
        document.body.appendChild(container);
        qs('#hh1-ai-resume-close').addEventListener('click', () => container.remove());
        qs('#hh1-ai-resume-copy').addEventListener('click', async () => {
            await navigator.clipboard.writeText(qs('#hh1-ai-resume-text').value);
            notify('Улучшенные формулировки скопированы.');
        });
        qs('#hh1-ai-resume-apply').addEventListener('click', () => startResumeAutofill(result));
    }

    let resumeAutofillObserver;
    const autofilledResumeControls = new WeakSet();

    function isVisible(element) {
        return element && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
    }

    function resumeControls() {
        return qsa('input:not([type="hidden"]):not([type="file"]), textarea, [contenteditable="true"]')
            .filter(isVisible);
    }

    function controlDescriptor(control) {
        const label = control.id ? qs(`label[for="${CSS.escape(control.id)}"]`) : null;
        const own = [
            control.name,
            control.id,
            control.getAttribute('data-qa'),
            control.getAttribute('placeholder'),
            control.getAttribute('aria-label'),
            label?.textContent,
            control.closest('label')?.textContent
        ].filter(Boolean).join(' ');
        const context = control.closest('[role="dialog"], form, [data-qa*="experience"], section')?.textContent || '';
        return `${own} ${context.slice(0, 500)}`.replace(/\s+/g, ' ').toLowerCase();
    }

    function findResumeControl(pattern, used) {
        return resumeControls().find(control =>
            !used.has(control)
            && !autofilledResumeControls.has(control)
            && pattern.test(controlDescriptor(control))
        );
    }

    function fillResumeControl(control, value, used) {
        if (!control || !value) return false;
        setNativeValue(control, value);
        used.add(control);
        autofilledResumeControls.add(control);
        return true;
    }

    function fillOpenResumeEditor(draft) {
        const used = new Set();
        let filled = 0;

        const title = findResumeControl(/resume.{0,30}(title|position)|desired.{0,20}position|должност|желаем.{0,20}позици|названи.{0,20}резюме/i, used);
        if (fillResumeControl(title, draft.recommendedTitle, used)) filled++;

        const about = findResumeControl(/resume.{0,30}(about|summary)|about.{0,20}(me|candidate)|о себе|обо мне/i, used);
        if (fillResumeControl(about, draft.about, used)) filled++;

        const skills = findResumeControl(/key.{0,15}skills|resume.{0,20}skills|ключев.{0,20}навык|навык/i, used);
        if (fillResumeControl(skills, Array.isArray(draft.skills) ? draft.skills.join(', ') : '', used)) filled++;

        const experience = Array.isArray(draft.experience) ? draft.experience : [];
        experience.forEach(item => {
            const identity = [item.company, item.position].filter(Boolean)
                .map(value => String(value).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                .join('|');
            if (!identity || !item.description) return;
            const description = findResumeControl(new RegExp(`(${identity}).{0,500}(description|обязан|опыт)|description.{0,500}(${identity})`, 'i'), used);
            if (fillResumeControl(description, item.description, used)) filled++;
        });

        return filled;
    }

    function findResumeEditTrigger() {
        return qsa('a[href*="resume"], button, [role="button"]').find(element => {
            if (!isVisible(element)) return false;
            const text = `${element.textContent || ''} ${element.getAttribute('data-qa') || ''}`
                .replace(/\s+/g, ' ')
                .trim();
            return /^(редактировать резюме|изменить резюме|edit resume)$/i.test(text);
        });
    }

    function startResumeAutofill(draft = GM_getValue(CONFIG.storage.resumeDraft, null)) {
        if (!draft) {
            notify('Сначала выполните AI-анализ резюме.', true);
            return;
        }

        GM_setValue(CONFIG.storage.resumeDraft, draft);
        resumeAutofillObserver?.disconnect();
        const fillNewControls = debounce(() => {
            const filled = fillOpenResumeEditor(draft);
            if (filled) notify(`Заполнено полей: ${filled}. Проверьте данные перед сохранением.`);
        }, 150);
        resumeAutofillObserver = new MutationObserver(fillNewControls);
        resumeAutofillObserver.observe(document.body, { childList: true, subtree: true });
        const observer = resumeAutofillObserver;
        setTimeout(() => {
            if (resumeAutofillObserver === observer) observer.disconnect();
        }, 10 * 60 * 1000);

        const filled = fillOpenResumeEditor(draft);
        if (filled) {
            notify(`Заполнено полей: ${filled}. Проверьте данные перед сохранением.`);
            return;
        }

        const editTrigger = findResumeEditTrigger();
        if (editTrigger) editTrigger.click();
        notify('Автозаполнение включено. Скрипт заполнит поля редактора при их появлении.');
    }

    function buildSystemPrompt(mode, template) {
        const base = `
Ты оцениваешь вакансии для конкретного Senior PHP/Laravel backend-разработчика.
Используй только факты из профиля кандидата. Не выдумывай опыт, навыки и достижения.

Вес оценки:
- обязательный стек и backend-задачи: 35%;
- релевантный опыт и seniority: 25%;
- архитектура, high-load и microservices: 15%;
- английский язык: 10%;
- удалённая работа и география: 10%;
- остальные условия: 5%.

Жёсткие причины для skip:
- Junior или Intern;
- вакансия не относится к backend;
- основной стек не PHP;
- только офис в Азербайджане;
- обязательный английский C1 при B2 кандидата;
- обязательное разрешение на работу, которого у кандидата нет.

Красные флаги не придумывай.
Верни только валидный JSON без Markdown.
`;

        if (mode === 'card') {
            return `${base}
Формат:
{
  "score": 0,
  "decision": "apply|review|skip",
  "summary": "Одно короткое предложение на русском",
  "redFlags": ["Красный флаг"]
}`;
        }

        return `${base}
Тип письма: ${template}.

Формат:
{
  "score": 0,
  "decision": "apply|review|skip",
  "summary": "2-4 предложения на русском",
  "strengths": ["Сильная сторона"],
  "gaps": ["Несовпадение или риск"],
  "redFlags": ["Красный флаг"],
  "coverLetter": "Полное сопроводительное письмо"
}

Правила письма:
- русский язык;
- 130-190 слов;
- начало: "Здравствуйте! Меня зовут Микаил Гусейнов.";
- указать конкретную должность или задачи вакансии;
- использовать 2-3 наиболее релевантных факта;
- допустим маркированный список;
- не копировать описание вакансии;
- не придумывать опыт;
- не указывать телефон, email и ссылки;
- завершение: "С уважением,\\n\\nМикаил Гусейнов".

Адаптация:
fintech — Dukascopy Bank, надёжность, безопасность, банковские интеграции.
highload — производительность, REST API, Redis, базы данных, масштабируемость.
microservices — сервисная архитектура, Docker, Kubernetes, интеграции.
fullstack — backend остаётся основной специализацией.
laravel — PHP 8+, Laravel, REST API, SQL, Docker.
`;
    }

    function getApiKey() {
        let key = GM_getValue(CONFIG.storage.apiKey, '');
        if (!key) {
            key = prompt('Вставьте API-ключ OpenCode Go:')?.trim() || '';
            if (key) GM_setValue(CONFIG.storage.apiKey, key);
        }
        if (!key) throw new Error('API-ключ не задан');
        return key;
    }

    function configureApiKey() {
        const oldKey = GM_getValue(CONFIG.storage.apiKey, '');
        const key = prompt('API-ключ OpenCode Go:', oldKey);
        if (key === null) return;
        GM_setValue(CONFIG.storage.apiKey, key.trim());
        notify(key.trim() ? 'API-ключ сохранён' : 'API-ключ удалён');
    }

    function injectStyles() {
        if (qs('#hh1-ai-v2-styles')) return;
        const style = document.createElement('style');
        style.id = 'hh1-ai-v2-styles';
        style.textContent = `
#hh1-ai-toolbar {position:fixed;right:18px;bottom:18px;z-index:2147483646;display:flex;gap:8px;padding:10px;border:1px solid #d8dce2;border-radius:12px;background:#fff;box-shadow:0 10px 30px rgba(0,0,0,.18);font:13px Arial,sans-serif}
#hh1-ai-toolbar button,.hh1-ai-btn {border:1px solid #c7ccd1;border-radius:8px;background:#fff;padding:8px 10px;font-weight:600;cursor:pointer}
#hh1-ai-toolbar button.primary,.hh1-ai-btn.primary {background:#1785e5;border-color:#1785e5;color:#fff}
#hh1-ai-toolbar button:disabled,.hh1-ai-btn:disabled {opacity:.55;cursor:wait}
.hh1-ai-card-badge {display:inline-flex;align-items:center;gap:6px;margin:8px 0;padding:6px 9px;border-radius:7px;font:600 13px Arial,sans-serif}
.hh1-ai-card-badge.apply {background:#dcf5e7;color:#116b3b}
.hh1-ai-card-badge.review {background:#fff0c7;color:#765000}
.hh1-ai-card-badge.skip {background:#ffe2e2;color:#941f1f}
.hh1-ai-card-badge.loading {background:#edf1f5;color:#48515a}
.hh1-ai-hidden {display:none!important}
#hh1-ai-panel {position:fixed;top:72px;right:18px;z-index:2147483647;width:420px;max-height:calc(100vh - 95px);overflow:auto;padding:16px;border:1px solid #d8dce2;border-radius:14px;background:#fff;box-shadow:0 12px 40px rgba(0,0,0,.2);font:14px/1.45 Arial,sans-serif;color:#171717}
#hh1-ai-panel * {box-sizing:border-box}
.hh1-ai-row {display:flex;align-items:center;justify-content:space-between;gap:8px}
.hh1-ai-actions {display:flex;gap:7px;flex-wrap:wrap;margin:10px 0}
.hh1-ai-status {padding:9px;border-radius:8px;background:#f1f4f7;white-space:pre-wrap}
.hh1-ai-score {font-size:27px;font-weight:700}
.hh1-ai-chip {padding:4px 7px;border-radius:6px;background:#edf1f5;font-weight:700}
.hh1-ai-list {padding-left:20px}
.hh1-ai-letter {width:100%;min-height:260px;padding:10px;border:1px solid #c7ccd1;border-radius:8px;resize:vertical;font:14px/1.45 Arial,sans-serif}
#hh1-ai-history {position:fixed;inset:5vh 5vw;z-index:2147483647;overflow:auto;padding:18px;border-radius:14px;background:#fff;box-shadow:0 20px 70px rgba(0,0,0,.35);font:14px Arial,sans-serif}
#hh1-ai-resume-review {position:fixed;inset:4vh 10vw;z-index:2147483647;overflow:auto;padding:20px;border-radius:14px;background:#fff;box-shadow:0 20px 70px rgba(0,0,0,.35);font:14px/1.45 Arial,sans-serif;color:#171717}
#hh1-ai-resume-review * {box-sizing:border-box}
#hh1-ai-resume-review .hh1-ai-letter {min-height:360px}
#hh1-ai-history table {width:100%;border-collapse:collapse}
#hh1-ai-history th,#hh1-ai-history td {padding:8px;border-bottom:1px solid #ddd;text-align:left}
#hh1-ai-history .close {position:sticky;top:0;float:right}
`;
        document.head.appendChild(style);
    }

    function addToolbar() {
        if (qs('#hh1-ai-toolbar')) return;
        const toolbar = document.createElement('div');
        toolbar.id = 'hh1-ai-toolbar';
        toolbar.innerHTML = `
            ${isSearchPage() ? `
                <button id="hh1-ai-scan" class="primary" type="button">AI: оценить вакансии</button>
                <button id="hh1-ai-toggle-hidden" type="button">Показать скрытые</button>
            ` : ''}
            ${isConversationPage() ? `
                <button id="hh1-ai-chat-reply" class="primary" type="button">AI: ответить</button>
            ` : ''}
            ${isResumePage() ? `
                <button id="hh1-ai-improve-resume" class="primary" type="button">AI: улучшить резюме</button>
            ` : ''}
            <button id="hh1-ai-history-btn" type="button">История</button>
            <button id="hh1-ai-profile-btn" type="button"></button>
            <button id="hh1-ai-key-btn" type="button">API-ключ</button>
        `;
        document.body.appendChild(toolbar);
        qs('#hh1-ai-scan')?.addEventListener('click', scanSearchPage);
        qs('#hh1-ai-toggle-hidden')?.addEventListener('click', toggleHiddenCards);
        qs('#hh1-ai-chat-reply')?.addEventListener('click', replyInChat);
        qs('#hh1-ai-improve-resume')?.addEventListener('click', improveResume);
        qs('#hh1-ai-history-btn').addEventListener('click', showHistory);
        qs('#hh1-ai-key-btn').addEventListener('click', configureApiKey);
        const profileBtn = qs('#hh1-ai-profile-btn');
        profileBtn.textContent = isResumePage()
            ? 'Профиль из резюме'
            : GM_getValue(CONFIG.storage.profile, '')
                ? 'Профиль: резюме'
                : 'Профиль: шаблон';
        profileBtn.addEventListener('click', handleProfileButton);
    }

    function getSearchCards() {
        return qsa('[data-qa="vacancy-serp__vacancy"],[data-qa="serp-item"],.serp-item').map(card => {
            const link = qs('a[href*="/vacancy/"]', card);
            const id = vacancyIdFromUrl(link?.href);
            return id ? { card, link, id } : null;
        }).filter(Boolean);
    }

    let scanning = false;
    let failedIds = [];
    const pendingCards = new Set();

    async function scanSearchPage() {
        if (scanning) return;
        const button = qs('#hh1-ai-scan');
        if (!button) return;

        let items;
        if (failedIds.length) {
            items = getSearchCards().filter(item => failedIds.includes(item.id));
            if (!items.length) {
                notify('Карточки с ошибками не найдены на странице', true);
                return;
            }
        } else {
            items = getSearchCards();
            if (!items.length) {
                notify('Карточки вакансий не найдены', true);
                return;
            }
        }

        scanning = true;
        button.disabled = true;
        failedIds = [];

        const total = items.length;
        let index = 0;
        let done = 0;
        const updateLabel = () => { button.textContent = `AI: ${done}/${total}`; };
        updateLabel();

        async function worker() {
            while (index < items.length) {
                const item = items[index++];
                try {
                    await analyzeSearchCard(item, true);
                } catch (error) {
                    failedIds.push(item.id);
                    renderCardError(item, error);
                }
                done++;
                updateLabel();
            }
        }

        await Promise.all(Array.from({ length: Math.min(CONFIG.searchConcurrency, items.length) }, worker));
        scanning = false;
        button.disabled = false;
        button.textContent = failedIds.length ? `Повторить ошибки (${failedIds.length})` : 'AI: обновить оценки';
        notify(failedIds.length
            ? `Готово: ${total - failedIds.length}/${total}. Ошибок: ${failedIds.length} — нажмите «Повторить ошибки».`
            : `Обработано вакансий: ${total}`);
    }

    async function analyzeSearchCard(item, force = false) {
        if (pendingCards.has(item.id)) return;
        const existing = getRecord(item.id);
        if (!force && existing?.analysis?.score !== undefined) {
            renderCardResult(item, existing.analysis);
            return;
        }

        const quickFlags = quickSkipReasons(cardText(item));
        if (quickFlags.length) {
            const info = cardInfo(item);
            const analysis = {
                score: 0,
                decision: 'skip',
                summary: quickFlags.join(', '),
                redFlags: quickFlags
            };
            saveRecord(item.id, {
                vacancy: { id: item.id, url: item.link?.href || '', ...info },
                analysis,
                status: 'skipped',
                analyzedAt: new Date().toISOString(),
                skippedLocally: true
            });
            renderCardResult(item, analysis);
            return;
        }

        pendingCards.add(item.id);
        try {
            renderCardLoading(item);
            const vacancy = await fetchVacancy(item.id);
            const analysis = await analyzeVacancy(vacancy, 'card');

            saveRecord(item.id, {
                vacancy,
                analysis,
                status: analysis.decision === 'skip' ? 'skipped' : 'analyzed',
                analyzedAt: new Date().toISOString()
            });

            renderCardResult(item, analysis);
        } finally {
            pendingCards.delete(item.id);
        }
    }

    function badgeHost(card) {
        return qs('[data-qa="serp-item__title"]', card)?.parentElement || qs('a[href*="/vacancy/"]', card)?.parentElement || card;
    }

    function removeCardBadge(card) {
        qsa('.hh1-ai-card-badge', card).forEach(el => el.remove());
    }

    function renderCardLoading(item) {
        removeCardBadge(item.card);
        badgeHost(item.card).insertAdjacentHTML('beforeend', '<div class="hh1-ai-card-badge loading">AI анализирует…</div>');
    }

    function renderCardError(item, error) {
        removeCardBadge(item.card);
        badgeHost(item.card).insertAdjacentHTML('beforeend', `<div class="hh1-ai-card-badge skip">Ошибка: ${escapeHtml(error.message)}</div>`);
    }

    function renderCardResult(item, result) {
        removeCardBadge(item.card);
        const decision = result.decision || scoreDecision(result.score);
        const flags = (result.redFlags || []).slice(0, 2);
        const tooltip = [result.summary, ...flags].filter(Boolean).join('\n');

        badgeHost(item.card).insertAdjacentHTML('beforeend', `<div class="hh1-ai-card-badge ${decision}" title="${escapeHtml(tooltip)}">${Number(result.score) || 0}% · ${decisionLabel(decision)}${flags.length ? ` · ⚠ ${flags.length}` : ''}</div>`);

        if (getSettings().autoHideSkipped && decision === 'skip') {
            item.card.classList.add('hh1-ai-hidden');
        }
    }

    function toggleHiddenCards() {
        const cards = getSearchCards().map(item => item.card);
        const anyHidden = cards.some(card => card.classList.contains('hh1-ai-hidden'));

        cards.forEach(card => {
            if (anyHidden) {
                card.classList.remove('hh1-ai-hidden');
                return;
            }
            const id = vacancyIdFromUrl(qs('a[href*="/vacancy/"]', card)?.href);
            if (getRecord(id)?.analysis?.decision === 'skip') card.classList.add('hh1-ai-hidden');
        });

        qs('#hh1-ai-toggle-hidden').textContent = anyHidden ? 'Скрыть неподходящие' : 'Показать скрытые';
    }

    function createVacancyPanel() {
        if (qs('#hh1-ai-panel')) return;
        const panel = document.createElement('section');
        panel.id = 'hh1-ai-panel';
        panel.innerHTML = `
            <div class="hh1-ai-row">
                <strong>HH1 AI Job Accelerator</strong>
                <button id="hh1-ai-close" class="hh1-ai-btn" type="button">×</button>
            </div>
            <div id="hh1-ai-status" class="hh1-ai-status">Готов к анализу.</div>
            <div class="hh1-ai-actions">
                <button id="hh1-ai-analyze" class="hh1-ai-btn primary" type="button">Анализировать</button>
                <button id="hh1-ai-insert" class="hh1-ai-btn" type="button">Быстрый отклик</button>
            </div>
            <div id="hh1-ai-result" hidden>
                <div class="hh1-ai-row">
                    <span id="hh1-ai-score" class="hh1-ai-score"></span>
                    <span id="hh1-ai-decision" class="hh1-ai-chip"></span>
                </div>
                <p id="hh1-ai-summary"></p>
                <details open><summary>Сильные стороны</summary><ul id="hh1-ai-strengths" class="hh1-ai-list"></ul></details>
                <details><summary>Пробелы</summary><ul id="hh1-ai-gaps" class="hh1-ai-list"></ul></details>
                <details open><summary>Красные флаги</summary><ul id="hh1-ai-flags" class="hh1-ai-list"></ul></details>
                <label><strong>Сопроводительное письмо</strong></label>
                <textarea id="hh1-ai-letter" class="hh1-ai-letter"></textarea>
                <div class="hh1-ai-actions">
                    <button id="hh1-ai-copy" class="hh1-ai-btn" type="button">Копировать</button>
                    <button id="hh1-ai-applied" class="hh1-ai-btn primary" type="button">Отметить: откликнулся</button>
                    <button id="hh1-ai-skip" class="hh1-ai-btn" type="button">Пропустить</button>
                </div>
            </div>
        `;
        document.body.appendChild(panel);

        qs('#hh1-ai-close').addEventListener('click', () => panel.remove());
        qs('#hh1-ai-analyze').addEventListener('click', analyzeCurrentVacancy);
        qs('#hh1-ai-insert').addEventListener('click', fastApply);
        qs('#hh1-ai-copy').addEventListener('click', copyLetter);
        qs('#hh1-ai-applied').addEventListener('click', () => markStatus('applied'));
        qs('#hh1-ai-skip').addEventListener('click', () => markStatus('skipped'));
        qs('#hh1-ai-letter').addEventListener('input', debounce(saveEditedLetter, 350));
        restoreCurrentRecord();
    }

    async function analyzeCurrentVacancy() {
        setPanelStatus('Загружаю и анализирую вакансию…');
        const button = qs('#hh1-ai-analyze');
        button.disabled = true;

        try {
            const vacancy = await fetchVacancy(currentVacancyId());

            const quickFlags = quickSkipReasons([vacancy.title, vacancy.area, vacancy.description].join('\n'));
            if (quickFlags.length) {
                const analysis = {
                    score: 0,
                    decision: 'skip',
                    summary: `Скорее всего не подходит: ${quickFlags.join(', ')}`,
                    strengths: [],
                    gaps: [],
                    redFlags: quickFlags
                };
                saveRecord(vacancy.id, {
                    vacancy,
                    analysis,
                    status: 'skipped',
                    analyzedAt: new Date().toISOString(),
                    skippedLocally: true
                });
                renderFullResult(analysis);
                setPanelStatus('Быстрый локальный анализ: пропуск.');
                return;
            }

            const analysis = await analyzeVacancy(vacancy, 'full');
            saveRecord(vacancy.id, {
                vacancy,
                analysis,
                status: analysis.decision === 'skip' ? 'skipped' : 'analyzed',
                analyzedAt: new Date().toISOString()
            });
            renderFullResult(analysis);
            setPanelStatus('Анализ завершён.');
        } catch (error) {
            setPanelStatus(`Ошибка: ${error.message}`, true);
        } finally {
            button.disabled = false;
        }
    }

    function renderFullResult(result) {
        qs('#hh1-ai-result').hidden = false;
        qs('#hh1-ai-score').textContent = `${Number(result.score) || 0}%`;
        qs('#hh1-ai-decision').textContent = decisionLabel(result.decision);
        qs('#hh1-ai-summary').textContent = result.summary || '';
        fillList('#hh1-ai-strengths', result.strengths);
        fillList('#hh1-ai-gaps', result.gaps);
        fillList('#hh1-ai-flags', result.redFlags);
        qs('#hh1-ai-letter').value = result.coverLetter || '';
    }

    function fillList(selector, items = []) {
        qs(selector).innerHTML = items.length ? items.map(item => `<li>${escapeHtml(item)}</li>`).join('') : '<li>Не обнаружено</li>';
    }

    function restoreCurrentRecord() {
        const record = getRecord(currentVacancyId());
        if (!record?.analysis) return;
        renderFullResult(record.analysis);
        if (record.editedLetter) qs('#hh1-ai-letter').value = record.editedLetter;
        setPanelStatus(`Ранее обработана. Статус: ${statusLabel(record.status)}`);
    }

    function saveEditedLetter() {
        const id = currentVacancyId();
        const letter = qs('#hh1-ai-letter')?.value || '';
        if (id) saveRecord(id, { editedLetter: letter });
    }

    async function fastApply() {
        let letter = qs('#hh1-ai-letter')?.value?.trim();
        if (!letter) {
            await analyzeCurrentVacancy();
            letter = qs('#hh1-ai-letter')?.value?.trim();
        }
        if (!letter) return;

        let textarea = findCoverLetterTextarea();
        if (!textarea) {
            qs('[data-qa="vacancy-response-link-top"],[data-qa="vacancy-response-link-bottom"],[data-qa="vacancy-response-button-top"]')?.click();
            for (let attempt = 0; attempt < 12 && !textarea; attempt++) {
                await sleep(250);
                textarea = findCoverLetterTextarea();
            }
        }

        if (!textarea) {
            await navigator.clipboard.writeText(letter);
            setPanelStatus('Поле письма не найдено. Текст скопирован.', true);
            return;
        }

        setNativeValue(textarea, letter);
        textarea.focus();
        saveRecord(currentVacancyId(), { status: 'ready_to_apply', editedLetter: letter });
        setPanelStatus('Письмо вставлено. Проверьте форму и отправьте отклик вручную.');
    }

    function findCoverLetterTextarea() {
        return qs('[data-qa="vacancy-response-popup-form-letter-input"],textarea[name="letter"],form textarea');
    }

    function setNativeValue(element, value) {
        if (element.isContentEditable) {
            element.textContent = value;
        } else {
            const prototype = element instanceof HTMLInputElement
                ? HTMLInputElement.prototype
                : HTMLTextAreaElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
            if (setter) setter.call(element, value);
            else element.value = value;
        }
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function collectChatMessages() {
        const selector = '[data-qa*="message"], [class*="chat-message"]';
        const nodes = qsa(selector).filter(node => !qsa(selector, node).length);
        const messages = nodes
            .map(el => (el.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(text => text.length > 1);
        return messages.slice(-30);
    }

    function findChatInput() {
        return qs('[data-qa="chat-input"], form textarea, textarea, [contenteditable="true"], .chat-message-input');
    }

    function setChatInputValue(input, value) {
        if (input.isContentEditable) {
            input.textContent = value;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return;
        }
        setNativeValue(input, value);
    }

    async function replyInChat() {
        const history = collectChatMessages();
        if (!history.length) {
            notify('Сообщения в чате не найдены', true);
            return;
        }

        notify('Готовлю короткий ответ…');
        try {
            const body = await apiRequest({
                method: 'POST',
                url: CONFIG.apiUrl,
                headers: {
                    Authorization: `Bearer ${getApiKey()}`,
                    'Content-Type': 'application/json'
                },
                service: 'OpenCode Go',
                data: JSON.stringify({
                    model: CONFIG.model,
                    messages: [
                        { role: 'system', content: buildChatSystemPrompt() },
                        { role: 'user', content: JSON.stringify({ chatHistory: history, candidateProfile: getProfile() }) }
                    ],
                    temperature: 0.3,
                    thinking: { type: 'disabled' },
                    max_tokens: 300,
                    stream: false
                })
            });

            const content = typeof body?.choices?.[0]?.message?.content === 'string'
                ? body.choices[0].message.content
                : '';
            if (!content.trim()) throw new Error('Модель не вернула ответ');

            const input = findChatInput();
            if (!input) {
                await navigator.clipboard.writeText(content.trim());
                notify('Поле ввода не найдено. Ответ скопирован.', true);
                return;
            }
            setChatInputValue(input, content.trim());
            input.focus();
            notify('Короткий ответ вставлен в чат. Проверьте и отправьте.');
        } catch (error) {
            notify(`Ошибка: ${error.message}`, true);
        }
    }

    async function copyLetter() {
        const value = qs('#hh1-ai-letter')?.value?.trim();
        if (!value) return;
        await navigator.clipboard.writeText(value);
        setPanelStatus('Письмо скопировано.');
    }

    function markStatus(status) {
        saveRecord(currentVacancyId(), { status, statusAt: new Date().toISOString() });
        setPanelStatus(`Статус: ${statusLabel(status)}`);
    }

    function showHistory() {
        qs('#hh1-ai-history')?.remove();
        const records = Object.values(getRecords()).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        const container = document.createElement('div');
        container.id = 'hh1-ai-history';
        container.innerHTML = `
            <button class="hh1-ai-btn close" id="hh1-ai-history-close" type="button">Закрыть</button>
            <h2>История вакансий</h2>
            <div class="hh1-ai-actions">
                <button class="hh1-ai-btn primary" id="hh1-ai-export" type="button">Экспорт CSV</button>
                <button class="hh1-ai-btn" id="hh1-ai-clear-skipped" type="button">Удалить пропущенные</button>
            </div>
            <table>
                <thead><tr><th>Дата</th><th>Вакансия</th><th>Компания</th><th>Оценка</th><th>Решение</th><th>Статус</th><th>Флаги</th></tr></thead>
                <tbody>
                    ${records.map(record => `
                        <tr>
                            <td>${formatDate(record.updatedAt)}</td>
                            <td><a href="${escapeHtml(record.vacancy?.url || `${siteBase()}/vacancy/${record.vacancyId}`)}" target="_blank">${escapeHtml(record.vacancy?.title || record.vacancyId)}</a></td>
                            <td>${escapeHtml(record.vacancy?.company || '')}</td>
                            <td>${record.analysis?.score ?? ''}</td>
                            <td>${decisionLabel(record.analysis?.decision)}</td>
                            <td>${statusLabel(record.status)}</td>
                            <td>${escapeHtml((record.analysis?.redFlags || []).join('; '))}</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        `;
        document.body.appendChild(container);

        qs('#hh1-ai-history-close').addEventListener('click', () => container.remove());
        qs('#hh1-ai-export').addEventListener('click', exportCsv);
        qs('#hh1-ai-clear-skipped').addEventListener('click', () => {
            const recordsMap = getRecords();
            Object.keys(recordsMap).forEach(id => {
                if (recordsMap[id].status === 'skipped') delete recordsMap[id];
            });
            saveRecords(recordsMap);
            container.remove();
            showHistory();
        });
    }

    function exportCsv() {
        const rows = [['vacancy_id', 'title', 'company', 'url', 'score', 'decision', 'status', 'red_flags', 'updated_at']];
        Object.values(getRecords()).forEach(record => {
            rows.push([
                record.vacancyId,
                record.vacancy?.title || '',
                record.vacancy?.company || '',
                record.vacancy?.url || '',
                record.analysis?.score ?? '',
                record.analysis?.decision || '',
                record.status || '',
                (record.analysis?.redFlags || []).join(' | '),
                record.updatedAt || ''
            ]);
        });

        const csv = rows.map(row => row.map(csvCell).join(',')).join('\n');
        const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `hh1-job-history-${new Date().toISOString().slice(0, 10)}.csv`;
        link.click();
        URL.revokeObjectURL(link.href);
    }

    function csvCell(value) {
        return `"${String(value ?? '').replaceAll('"', '""')}"`;
    }

    function scoreDecision(score) {
        const settings = getSettings();
        if (score >= settings.minApplyScore) return 'apply';
        if (score >= settings.minReviewScore) return 'review';
        return 'skip';
    }

    function decisionLabel(value) {
        return { apply: 'Откликаться', review: 'Проверить', skip: 'Пропустить' }[value] || value || '';
    }

    function statusLabel(value) {
        return {
            analyzed: 'Проанализирована',
            ready_to_apply: 'Письмо вставлено',
            applied: 'Откликнулся',
            skipped: 'Пропущена',
            later: 'Позже'
        }[value] || value || '';
    }

    function formatDate(value) {
        return value ? new Date(value).toLocaleString('ru-RU') : '';
    }

    function setPanelStatus(text, error = false) {
        const element = qs('#hh1-ai-status');
        if (!element) return;
        element.textContent = text;
        element.style.background = error ? '#ffeaea' : '#f1f4f7';
        element.style.color = error ? '#941f1f' : '#171717';
    }

    function notify(text, error = false) {
        if (isVacancyPage() && qs('#hh1-ai-status')) {
            setPanelStatus(text, error);
            return;
        }

        let element = qs('#hh1-ai-toast');
        if (!element) {
            element = document.createElement('div');
            element.id = 'hh1-ai-toast';
            Object.assign(element.style, {
                position: 'fixed', left: '20px', bottom: '20px', zIndex: 2147483647,
                padding: '10px 14px', borderRadius: '8px', background: '#222', color: '#fff', font: '14px Arial'
            });
            document.body.appendChild(element);
        }

        element.textContent = text;
        element.style.background = error ? '#941f1f' : '#222';
        clearTimeout(element.timeout);
        element.timeout = setTimeout(() => element.remove(), 3500);
    }

    function escapeHtml(value) {
        return String(value ?? '')
            .replaceAll('&', '&amp;')
            .replaceAll('<', '&lt;')
            .replaceAll('>', '&gt;')
            .replaceAll('"', '&quot;')
            .replaceAll("'", '&#039;');
    }

    function debounce(callback, delay) {
        let timer;
        return (...args) => {
            clearTimeout(timer);
            timer = setTimeout(() => callback(...args), delay);
        };
    }

    function addHotkeys() {
        document.addEventListener('keydown', event => {
            const activeTag = document.activeElement?.tagName;
            if (!event.altKey || /INPUT|TEXTAREA/.test(activeTag)) return;
            const key = event.key.toLowerCase();

            if (key === 'g' && isVacancyPage()) {
                event.preventDefault();
                analyzeCurrentVacancy();
            }
            if (key === 'i' && isVacancyPage()) {
                event.preventDefault();
                fastApply();
            }
            if (key === 'h') {
                event.preventDefault();
                showHistory();
            }
            if (key === 's' && isSearchPage()) {
                event.preventDefault();
                scanSearchPage();
            }
            if (key === 'a' && isConversationPage()) {
                event.preventDefault();
                replyInChat();
            }
        });
    }

    function initialize() {
        injectStyles();
        addToolbar();

        if (isVacancyPage()) createVacancyPanel();
        if (isSearchPage()) {
            getSearchCards().forEach(item => {
                const existing = getRecord(item.id);
                if (existing?.analysis) renderCardResult(item, existing.analysis);
            });
        }

        addHotkeys();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize, { once: true });
    } else {
        initialize();
    }
})();
