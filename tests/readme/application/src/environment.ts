/** The environment, already validated: every value the README's examples read is a string. */
export declare const environment: Readonly<
  Record<
    | 'AUTH0_ISSUER'
    | 'EVENT_EXCHANGE_CLIENT_ID'
    | 'EVENT_EXCHANGE_CLIENT_SECRET'
    | 'EVENT_EXCHANGE_TOKEN_KEY'
    | 'EVENT_EXCHANGE_AUDIENCE'
    | 'EVENT_EXCHANGE_BASE_URL'
    | 'EVENT_EXCHANGE_HEARTBEAT_URL'
    | 'ALEXANDRIA_CLIENT_ID'
    | 'ALEXANDRIA_EVENT_EXCHANGE_AUDIENCE'
    | 'IDENTITY_CLIENT_ID'
    | 'IDENTITY_EVENT_EXCHANGE_AUDIENCE'
    | 'IDENTITY_EVENT_EXCHANGE_URL',
    string
  >
>;
