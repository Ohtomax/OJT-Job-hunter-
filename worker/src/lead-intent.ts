export const deliverables = /\b(booking (?:website|system)|online (?:store|shop)|website redesign|landing page|e-?commerce (?:site|website|store)|(?:wordpress|business|company) site|website|web site|web development)\b/i;
export const buyer = /\b(looking for|need(?:s|ed)?|require(?:s|d)?|seeking|hiring (?:a |someone)|commission|help (?:with|build)|gusto kong|kailangan|lf|gagawa|pagawa|ipagawa|magpagawa|hanap)\b/i;
export const promotion = /\b(gumagawa ako|gumagawa kami|i build websites|we build websites|website services for hire|pm for rates|available for hire|our website services)\b/i;
export const employment = /\b(ojt|interns?|internships?|on[- ]the[- ]job training|(?:full|part)[ -]?time|permanent (?:role|position)|job (?:opening|vacancy)|send your (?:cv|résumé|resume)|salaried role|staff position)\b/i;

// Avoid retaining unrelated public group conversations. A request naming only
// a developer can enter review, but matching still requires a deliverable.
export function potentialWebRequest(text: string) {
  return buyer.test(text) && !promotion.test(text) && !employment.test(text)
    && (deliverables.test(text) || /\bweb (?:developer|designer)\b/i.test(text));
}
