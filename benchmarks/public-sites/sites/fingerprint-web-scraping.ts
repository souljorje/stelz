import {
  assessment,
  clean,
  detailsFor,
  type Field,
  fields,
  pending,
  type PublicSite,
  section,
  VALUE_ROLES,
} from '../verdicts.ts';

const FLIGHT_HEADING = "Search for today's flights";
const FLIGHT_FIELDS = ['Departure', 'Arrival', 'Price per adult', 'Total'];

function money(value: string): boolean {
  return /(?:[$€£₾₽¥₹₩₺₫฿]|\b(?:USD|EUR|GBP|GEL|RUB|JPY|CNY|INR|CAD|AUD|CHF|TRY|AED))\s*\d[\d,.]*|\d[\d,.]*\s*(?:[$€£₾₽¥₹₩₺₫฿]|\b(?:USD|EUR|GBP|GEL|RUB|JPY|CNY|INR|CAD|AUD|CHF|TRY|AED)\b)/i.test(
    value,
  );
}

function flightCard(observed: Field[]): boolean {
  return FLIGHT_FIELDS.every((label) => {
    const field = observed.find((field) => field.label === label);
    if (
      !field ||
      field.busy ||
      !field.value ||
      pending(field.value) ||
      /^(?:unknown|n\/a|select|choose|example|sample)\b/i.test(field.value)
    ) {
      return false;
    }
    return label === 'Price per adult' || label === 'Total'
      ? money(field.value)
      : true;
  });
}

export default {
  id: 'fingerprint-web-scraping',
  name: 'Fingerprint web scraping',
  url: 'https://demo.fingerprint.com/web-scraping',
  screenshot: { heading: FLIGHT_HEADING, control: 'Search' },
  assess({ nodes }) {
    const scope = section(nodes, FLIGHT_HEADING, /^learn more$/);
    if (!scope) {
      return assessment('INCONCLUSIVE', 'The flight result section is absent.');
    }
    const messages = scope.filter((node) => VALUE_ROLES.has(node.role));
    const denied = messages.find((node) =>
      /^(?:(?:error|result|status): )?(?:you are a bot|bot detected|automation detected|browser tampering detected|tampering detected|access denied|access blocked|request blocked|suspicious activity detected)(?:[.!]|[!:] .*)?$/.test(
        clean(node.text).toLowerCase(),
      ),
    );
    if (denied) {
      return assessment(
        'FAIL',
        'The flight result reports bot detection, tampering, or denied access.',
        { result: denied.text },
      );
    }
    const error = messages.find((node) =>
      /^(?:error|(?:network|application|server|internal server) error|service unavailable|request timed out|(?:failed|unable) to (?:load|fetch|retrieve)(?: (?:the )?(?:flights|results|data))?|something went wrong|an error occurred)(?:[.!]|[.:] .*)?$/.test(
        clean(node.text).toLowerCase(),
      ),
    );
    if (error) {
      return assessment(
        'ERROR',
        'The flight result reports an operational error.',
        { error: error.text },
      );
    }
    if (scope.some((node) => node.busy || pending(node.text))) {
      return assessment(
        'INCONCLUSIVE',
        'The flight results are still loading.',
      );
    }
    const observed = fields(scope, FLIGHT_FIELDS, { spaceSeparator: true });
    for (let i = 0; i < observed.length; i++) {
      if (observed[i]!.label !== 'Departure') {
        continue;
      }
      let end = i + 1;
      while (end < observed.length && observed[end]!.label !== 'Departure') {
        end++;
      }
      let container = scope.find(
        (node) => node.index === observed[i]!.index,
      )?.parent;
      while (
        container &&
        !/^(?:article|listitem|group)$/.test(container.role)
      ) {
        container = container.parent;
      }
      const card = observed
        .slice(i, end)
        .filter(
          (field) =>
            !container ||
            (field.index > container.index && field.index < container.end),
        );
      if (flightCard(card)) {
        return assessment(
          'PASS',
          'A rendered flight card contains routes and prices.',
          detailsFor(card),
        );
      }
    }
    for (const node of scope) {
      if (
        !/^(?:article|listitem|group|row|text|generic|paragraph)$/.test(
          node.role,
        ) ||
        node.busy
      ) {
        continue;
      }
      const card =
        /^Departure[: ]+(.+?)\s+Arrival[: ]+(.+?)\s+Price per adult[: ]+(.+?)\s+Total[: ]+(.+)$/i.exec(
          node.text,
        );
      if (!card) {
        continue;
      }
      const values = FLIGHT_FIELDS.map((label, i) => ({
        label,
        value: card[i + 1]!,
        index: node.index,
        busy: false,
      }));
      if (flightCard(values)) {
        return assessment(
          'PASS',
          'A rendered flight card contains routes and prices.',
          detailsFor(values),
        );
      }
    }
    return assessment(
      'INCONCLUSIVE',
      'No complete rendered flight card is present.',
      detailsFor(observed),
    );
  },
} as const satisfies PublicSite;
