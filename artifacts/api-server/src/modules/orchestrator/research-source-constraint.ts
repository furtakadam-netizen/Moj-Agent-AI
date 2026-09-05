export type ExactUrlSourceConstraint = {
  kind: "EXACT_URL";
  url: string;
};

const URL_PATTERN = /https?:\/\/[^\s<>"')\]]+/i;
const NO_SEARCH_PATTERN =
  /\b(?:nie\s+używaj|nie\s+korzystaj\s+z|do\s+not\s+use|without)\b[^.\n]{0,80}\b(?:web\.search|search|wyszukiw\w*)\b/i;
const NO_OTHER_SOURCES_PATTERN =
  /\b(?:nie\s+używaj|nie\s+korzystaj\s+z|do\s+not\s+use|only|tylko)\b[^.\n]{0,100}\b(?:innych\s+źródeł|other\s+sources|other\s+source|innego\s+źródła|this\s+source|tego\s+źródła)(?=\s|$|[.,!?])/i;

export const exactUrlSourceConstraint = (
  request: string,
): ExactUrlSourceConstraint | undefined => {
  const url = request.match(URL_PATTERN)?.[0]?.replace(/[.,;:!?]+$/, "");
  if (
    !url ||
    !NO_SEARCH_PATTERN.test(request) ||
    !NO_OTHER_SOURCES_PATTERN.test(request)
  ) {
    return undefined;
  }
  return { kind: "EXACT_URL", url };
};
