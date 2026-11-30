export function mediaType(request: Request): string | undefined {
  return request.headers
    .get('content-type')
    ?.split(';')[0]
    ?.trim()
    .toLowerCase();
}
