import { serializeNodeToMarkdown } from '../lib/markdownUtil';
import { Heading, Provider, Turn } from '../types';

const QUERY_SELECTOR = '.group\\/query.relative';
const TURN_ROOT_SELECTOR = 'div.-inset-md.absolute';
const RESPONSE_CONTAINER_SELECTOR = '.pb-md';
const RESPONSE_SELECTOR = '.prose';
const HISTORY_NOISE_PATTERN = /history\s*view\s*all/i;
const MAX_TURN_CONTAINER_DEPTH = 4;

type ResponseCandidate = {
    element: HTMLElement;
    text: string;
    headings: Heading[];
};

const isVisible = (element: HTMLElement) => {
    const style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
};

const isNestedMatch = (element: HTMLElement, selector: string) => {
    const parentMatch = element.parentElement?.closest(selector);
    return !!parentMatch && parentMatch !== element;
};

const stripControls = (element: HTMLElement) => {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('button, svg, path, style, script, noscript').forEach((node) => node.remove());
    clone.querySelectorAll('[data-testid="copy-query-button"]').forEach((node) => node.remove());
    return clone;
};

const getPlainText = (element: HTMLElement | null) =>
    (element?.innerText || element?.textContent || '').replace(/\s+/g, ' ').trim();

const getMarkdownText = (element: HTMLElement | null) => {
    if (!element) return '';
    const clone = stripControls(element);
    return (serializeNodeToMarkdown(clone) || getPlainText(element) || '').replace(/\n{3,}/g, '\n\n').trim();
};

const normalizeText = (value: string) => value.replace(/\s+/g, ' ').trim();

const sortByDomOrder = <T extends HTMLElement>(elements: T[]) =>
    elements.sort((left, right) => {
        if (left === right) return 0;
        const position = left.compareDocumentPosition(right);
        return position & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

const getQueryContent = (queryElement: HTMLElement) => {
    const childCandidates = Array.from(queryElement.children)
        .filter((child): child is HTMLElement => child instanceof HTMLElement)
        .filter(isVisible);

    if (!childCandidates.length) return queryElement;

    return childCandidates.reduce<HTMLElement>((best, current) => {
        return getMarkdownText(current).length > getMarkdownText(best).length ? current : best;
    }, childCandidates[0]);
};

const getHeadings = (element: HTMLElement): Heading[] => {
    return Array.from(element.querySelectorAll<HTMLElement>('h1, h2, h3, h4'))
        .map((heading) => ({
            innerText: heading.innerText.trim(),
            element: heading,
            tagName: heading.tagName
        }))
        .filter((heading) => heading.innerText.length > 0);
};

const toTurnId = (element: HTMLElement, prefix: 'query' | 'response', index: number) => {
    const rawId =
        element.getAttribute('data-testid') ||
        element.getAttribute('data-id') ||
        element.getAttribute('id') ||
        `${prefix}-${index}`;
    return `perplexity-${rawId}`;
};

const isBefore = (left: HTMLElement, right: HTMLElement) =>
    !!(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);

const collectQueryElements = (root: ParentNode) =>
    sortByDomOrder(
        Array.from(root.querySelectorAll<HTMLElement>(QUERY_SELECTOR))
            .filter((queryElement) => isVisible(queryElement) && !isNestedMatch(queryElement, QUERY_SELECTOR))
    );

const buildResponseCandidate = (
    responseElement: HTMLElement,
    queryTexts: Set<string>
): ResponseCandidate | null => {
    const text = getMarkdownText(responseElement);
    const normalizedText = normalizeText(text || getPlainText(responseElement));

    if (!normalizedText) return null;
    if (queryTexts.has(normalizedText)) return null;
    if (HISTORY_NOISE_PATTERN.test(normalizedText)) return null;

    return {
        element: responseElement,
        text,
        headings: getHeadings(responseElement)
    };
};

const collectResponseCandidates = (
    root: ParentNode,
    queryTexts: Set<string>
): ResponseCandidate[] => {
    const candidateElements: HTMLElement[] = [];
    const responseContainers = sortByDomOrder(
        Array.from(root.querySelectorAll<HTMLElement>(RESPONSE_CONTAINER_SELECTOR))
            .filter((element) => !element.closest(QUERY_SELECTOR))
            .filter((element) => !isNestedMatch(element, RESPONSE_CONTAINER_SELECTOR))
    );

    responseContainers.forEach((container) => {
        const proseChildren = sortByDomOrder(
            Array.from(container.querySelectorAll<HTMLElement>(RESPONSE_SELECTOR))
                .filter((element) => !element.closest(QUERY_SELECTOR))
                .filter((element) => !isNestedMatch(element, RESPONSE_SELECTOR))
        );

        if (proseChildren.length > 0) {
            proseChildren.forEach((element) => candidateElements.push(element));
            return;
        }

        candidateElements.push(container);
    });

    const standaloneResponses = sortByDomOrder(
        Array.from(root.querySelectorAll<HTMLElement>(RESPONSE_SELECTOR))
            .filter((element) => !element.closest(QUERY_SELECTOR))
            .filter((element) => !element.closest(RESPONSE_CONTAINER_SELECTOR))
            .filter((element) => !isNestedMatch(element, RESPONSE_SELECTOR))
    );

    standaloneResponses.forEach((element) => candidateElements.push(element));

    const seenElements = new Set<HTMLElement>();
    const seenTexts = new Set<string>();

    return candidateElements.reduce<ResponseCandidate[]>((result, element) => {
        if (seenElements.has(element)) return result;
        seenElements.add(element);

        const candidate = buildResponseCandidate(element, queryTexts);
        if (!candidate) return result;

        const normalizedText = normalizeText(candidate.text);
        if (!normalizedText || seenTexts.has(normalizedText)) return result;

        seenTexts.add(normalizedText);
        result.push(candidate);
        return result;
    }, []);
};

const pickTurnContainer = (turnRoot: HTMLElement) => {
    let current = turnRoot.parentElement;
    let fallback: HTMLElement | null = null;
    let depth = 0;

    while (current && depth < MAX_TURN_CONTAINER_DEPTH) {
        const hasQuery = current.querySelector(QUERY_SELECTOR);
        const hasResponse = current.querySelector(RESPONSE_CONTAINER_SELECTOR) || current.querySelector(RESPONSE_SELECTOR);

        if (hasQuery || hasResponse) {
            if (!fallback) fallback = current;

            if (current.querySelectorAll(QUERY_SELECTOR).length <= 1) {
                return current;
            }
        }

        current = current.parentElement;
        depth += 1;
    }

    return fallback;
};

const collectTurnContainers = (root: ParentNode) => {
    const seen = new Set<HTMLElement>();

    return sortByDomOrder(
        Array.from(root.querySelectorAll<HTMLElement>(TURN_ROOT_SELECTOR))
            .map((turnRoot) => pickTurnContainer(turnRoot))
            .filter((container): container is HTMLElement => !!container)
            .filter((container) => {
                if (seen.has(container)) return false;
                seen.add(container);
                return true;
            })
    );
};

const pickBestResponseCandidate = (
    candidates: ResponseCandidate[],
    queryElement: HTMLElement,
    nextQueryElement?: HTMLElement
) => {
    const candidatesWithinBoundary = candidates.filter((candidate) => {
        if (!isBefore(queryElement, candidate.element)) return false;
        if (nextQueryElement && !isBefore(candidate.element, nextQueryElement)) return false;
        return true;
    });

    const candidatesAfterQuery = candidatesWithinBoundary.length > 0
        ? candidatesWithinBoundary
        : candidates.filter((candidate) => isBefore(queryElement, candidate.element));

    if (!candidatesAfterQuery.length) return null;

    return [...candidatesAfterQuery].sort((left, right) => {
        if (right.headings.length !== left.headings.length) {
            return right.headings.length - left.headings.length;
        }
        return right.text.length - left.text.length;
    })[0];
};

const buildUserTurn = (queryElement: HTMLElement, index: number): Turn | null => {
    const contentElement = getQueryContent(queryElement);
    const text = getMarkdownText(contentElement);
    if (!text) return null;

    return {
        id: toTurnId(contentElement, 'query', index),
        turnId: toTurnId(contentElement, 'query', index),
        role: 'user',
        element: contentElement,
        text,
        headings: []
    };
};

const buildAssistantTurn = (response: ResponseCandidate, index: number): Turn | null => {
    if (!response.text) return null;

    return {
        id: toTurnId(response.element, 'response', index),
        turnId: toTurnId(response.element, 'response', index),
        role: 'assistant',
        element: response.element,
        text: response.text,
        headings: response.headings
    };
};

export const perplexity: Provider = {
    name: 'perplexity',
    isMatch: () => {
        const host = window.location.hostname.toLowerCase();
        return host === 'perplexity.ai' || host === 'www.perplexity.ai' || host.endsWith('.perplexity.ai');
    },
    scrollContainerSelector: '.\\@container\\/main, main',
    getTurns: (container: HTMLElement): Turn[] => {
        const documentRoot = document.body || document.documentElement;
        const root = container?.querySelector(QUERY_SELECTOR) ? container : documentRoot;
        const queryElements = collectQueryElements(root);

        const queryTexts = new Set(
            queryElements
                .map((queryElement) => normalizeText(getMarkdownText(getQueryContent(queryElement))))
                .filter(Boolean)
        );

        const scopedResponses = collectResponseCandidates(root, queryTexts);
        const responseCandidates =
            scopedResponses.length > 0 || root === documentRoot
                ? scopedResponses
                : collectResponseCandidates(documentRoot, queryTexts);

        const scopedTurnContainers = collectTurnContainers(root);
        const turnContainers =
            scopedTurnContainers.length > 0 || root === documentRoot
                ? scopedTurnContainers
                : collectTurnContainers(documentRoot);
        const selectedResponseByQuery = new Map<HTMLElement, ResponseCandidate>();
        const usedResponses = new Set<HTMLElement>();

        turnContainers.forEach((turnContainer) => {
            const queryElement = collectQueryElements(turnContainer).find((query) => !selectedResponseByQuery.has(query));
            if (!queryElement) return;

            const queryIndex = queryElements.indexOf(queryElement);
            const nextQueryElement = queryIndex >= 0 ? queryElements[queryIndex + 1] : undefined;
            const containerResponses = responseCandidates.filter((candidate) =>
                turnContainer.contains(candidate.element) && !usedResponses.has(candidate.element)
            );
            const selectedResponse = pickBestResponseCandidate(containerResponses, queryElement, nextQueryElement);
            if (!selectedResponse) return;

            selectedResponseByQuery.set(queryElement, selectedResponse);
            usedResponses.add(selectedResponse.element);
        });

        queryElements.forEach((queryElement, index) => {
            if (selectedResponseByQuery.has(queryElement)) return;

            const nextQueryElement = queryElements[index + 1];
            const availableResponses = responseCandidates.filter((candidate) => !usedResponses.has(candidate.element));
            const selectedResponse = pickBestResponseCandidate(availableResponses, queryElement, nextQueryElement);
            if (!selectedResponse) return;

            selectedResponseByQuery.set(queryElement, selectedResponse);
            usedResponses.add(selectedResponse.element);
        });

        const turns: Turn[] = [];
        queryElements.forEach((queryElement, index) => {
            const userTurn = buildUserTurn(queryElement, index);
            if (userTurn) {
                turns.push(userTurn);
            }

            const selectedResponse = selectedResponseByQuery.get(queryElement);
            if (!selectedResponse) return;

            const assistantTurn = buildAssistantTurn(selectedResponse, index);
            if (assistantTurn) {
                turns.push(assistantTurn);
            }
        });

        return turns;
    },
    getChatTitle: () => document.title || null
};
