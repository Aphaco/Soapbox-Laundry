// import serverless from 'serverless-http';
// import app from '../../server/index.js';

// const run = serverless(app);

// export const handler = (event, context) => {
//   // The redirect delivers the path as /.netlify/functions/api/xyz.
//   // Your Express routes are /api/xyz, so translate it.
//   event.path = event.path.replace(/^\/\.netlify\/functions\/api/, '/api');
//   return run(event, context);
// };
app.get('/api/config', (_req, res) => {
  res.json({
    currency: CURRENCY,
    paystackConfigured: Boolean(SECRET),
    supabaseConfigured: Boolean(supabase),
    debugEnv: {
      urlSet: Boolean(process.env.SUPABASE_URL),
      serviceKeySet: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
      // names only, never values
      namesContainingSUPA: Object.keys(process.env)
        .filter((k) => k.toUpperCase().includes('SUPA'))
        .map((k) => JSON.stringify(k)),
    },
  });
});