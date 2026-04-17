export interface HyperdriveConfig {
  connectionString: string;
}

export class HyperdriveImpl {
  readonly connectionString: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;

  constructor(connectionString: string) {
    this.connectionString = connectionString;

    // Parse postgresql://user:password@host:port/database
    const url = new URL(connectionString);
    this.host = url.hostname;
    this.port = url.port ? parseInt(url.port, 10) : 5432;
    this.user = decodeURIComponent(url.username);
    this.password = decodeURIComponent(url.password);
    this.database = url.pathname.slice(1); // Remove leading /
  }
}

export function createHyperdrive(connectionString: string): HyperdriveImpl {
  return new HyperdriveImpl(connectionString);
}