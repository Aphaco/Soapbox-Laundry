import serverless from 'serverless-http';
import app from '../../server/index.js';

const run = serverless(app);

export const handler = (event, context) => {
  // The redirect delivers the path as /.netlify/functions/api/xyz.
  // Your Express routes are /api/xyz, so translate it.
  event.path = event.path.replace(/^\/\.netlify\/functions\/api/, '/api');
  return run(event, context);
};
