export type FilteringAction = 'block-domain' | 'allow-domain' | 'unblock-domain' | 'block-client' | 'allow-client'
export type DomainFilteringState = 'blocked' | 'allowed' | 'mixed' | 'unknown'
export type DomainFilteringStatus = {
  domain: string
  state: DomainFilteringState
  servers: Array<{ id: string; name: string; state: DomainFilteringState; error?: string }>
}
export type ClientFilteringStatus = Omit<DomainFilteringStatus, 'domain'> & { client: string }
export type FilteringStatusBatch = { domains: DomainFilteringStatus[]; clients: ClientFilteringStatus[] }
export type FilteringTargets = { domains: string[]; clients: string[] }
