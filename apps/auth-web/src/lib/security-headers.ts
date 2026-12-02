export function portalContentSecurityPolicy(appOrigin?: string): string {
  const formAction = appOrigin ? `'self' ${appOrigin}` : "'self'";
  return `frame-ancestors 'none'; base-uri 'self'; form-action ${formAction}`;
}
