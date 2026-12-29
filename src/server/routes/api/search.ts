import type { FastifyInstance } from 'fastify';
import { searchGlobal } from '../../services/globalSearchService.js';

export async function searchRoutes(app: FastifyInstance) {
  app.post<{ Body: { query: string; limit?: number } }>('/api/search', async (request) => {
    return searchGlobal(request.body?.query, request.body?.limit);
  });
}
