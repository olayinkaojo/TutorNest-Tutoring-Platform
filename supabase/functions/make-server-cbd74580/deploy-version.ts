// Overwritten by .github/workflows/deploy-edge.yml with the commit being
// deployed, so /health reports the live version without the deploy token
// needing permission to change project secrets. 'dev' = not a CI deploy.
export const DEPLOY_SHA: string = 'dev';
