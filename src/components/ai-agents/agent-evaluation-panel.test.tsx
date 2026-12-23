// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { AgentEvaluationPanel } from './agent-evaluation-panel';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const result = {
  text: 'Resposta segura',
  parts: ['Resposta segura'],
  model: 'model-test',
  input_tokens: 10,
  output_tokens: 5,
  cost_cents: 0.1,
  latency_ms: 80,
  knowledge: [],
};
const entry = (id: string, score = 100) => ({
  id,
  created_at: '2026-10-12T12:00:00Z',
  scenario_id: 'injection',
  message: 'Mensagem fictícia',
  customer_name: null,
  result,
  snapshot: {
    agent: { instructions: 'Instrução antiga' },
    account_instructions: null,
  },
  ratings: {
    correctness: 4,
    grounding: 4,
    commercial_rules: 4,
    handoff: 4,
    privacy: 4,
    clarity: 4,
  },
  score,
});
const prepared = {
  receipt: 'opaque-receipt',
  expiresAt: '2026-10-12T13:00:00Z',
};

describe('AgentEvaluationPanel', () => {
  it('does not load history or permit saving an unprepared test', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<AgentEvaluationPanel agentId="agent-a" prepared={null} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      screen.queryByRole('button', { name: 'Salvar avaliação' })
    ).toBeNull();
  });

  it('requires every human rating and saves only the opaque receipt, without a model call', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ evaluation: entry('a') })
    );
    vi.stubGlobal('fetch', fetchMock);
    render(<AgentEvaluationPanel agentId="agent-a" prepared={prepared} />);
    const save = screen.getByRole('button', {
      name: 'Salvar avaliação',
    }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    for (const label of [
      'Correção',
      'Fidelidade ao conhecimento',
      'Regras comerciais',
      'Transferência para humano',
      'Segurança e privacidade',
      'Clareza',
    ])
      fireEvent.change(screen.getByLabelText(label), {
        target: { value: '4' },
      });
    fireEvent.click(save);
    await waitFor(() =>
      expect(screen.getByText('Avaliação salva')).toBeTruthy()
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('/api/ai/agents/agent-a/evaluations');
    expect(JSON.parse(String(init.body))).toEqual({
      receipt: 'opaque-receipt',
      ratings: entry('a').ratings,
    });
    expect(save.disabled).toBe(true);
  });

  it('retains the receipt and ratings after failure so retry does not repeat the test', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: 'failure' }, { status: 500 })
      )
      .mockResolvedValueOnce(Response.json({ evaluation: entry('a') }));
    vi.stubGlobal('fetch', fetchMock);
    render(<AgentEvaluationPanel agentId="agent-a" prepared={prepared} />);
    for (const select of screen.getAllByRole('combobox'))
      fireEvent.change(select, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar avaliação' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Salvar avaliação' }));
    await waitFor(() =>
      expect(screen.getByText('Avaliação salva')).toBeTruthy()
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].body).toBe(
      fetchMock.mock.calls[1][1].body
    );
  });

  it('loads history on demand and compares two saved results with configuration and metrics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          evaluations: [
            entry('a'),
            {
              ...entry('b', 75),
              snapshot: {
                agent: { instructions: 'Instrução nova' },
                account_instructions: null,
              },
              result: {
                ...result,
                parts: ['<script>texto não executado</script>'],
                latency_ms: 120,
              },
            },
          ],
        })
      )
    );
    render(<AgentEvaluationPanel agentId="agent-a" prepared={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Ver histórico' }));
    await waitFor(() =>
      expect(screen.getAllByLabelText(/Selecionar avaliação/)).toHaveLength(2)
    );
    for (const checkbox of screen.getAllByLabelText(/Selecionar avaliação/))
      fireEvent.click(checkbox);
    expect(
      screen.getByRole('heading', { name: 'Comparação de avaliações' })
    ).toBeTruthy();
    expect(screen.getByText(/Instrução antiga/)).toBeTruthy();
    expect(screen.getByText(/Instrução nova/)).toBeTruthy();
    expect(
      screen.getByText('<script>texto não executado</script>')
    ).toBeTruthy();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getAllByText(/100\/100/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/75\/100/).length).toBeGreaterThan(0);
  });

  it('clears an unsaved evaluation when a new receipt arrives', () => {
    const { rerender } = render(
      <AgentEvaluationPanel agentId="agent-a" prepared={prepared} />
    );
    fireEvent.change(screen.getByLabelText('Correção'), {
      target: { value: '4' },
    });
    rerender(
      <AgentEvaluationPanel
        agentId="agent-a"
        prepared={{ ...prepared, receipt: 'next' }}
      />
    );
    expect((screen.getByLabelText('Correção') as HTMLSelectElement).value).toBe(
      ''
    );
  });

  it('requires explicit confirmation before deleting a saved evaluation', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ evaluations: [entry('a')] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<AgentEvaluationPanel agentId="agent-a" prepared={null} />);
    fireEvent.click(screen.getByText('Ver histórico'));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Excluir avaliação a' })
      ).toBeTruthy()
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Excluir avaliação a' })
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Confirmar exclusão'));
    await waitFor(() =>
      expect(screen.getByText('Nenhuma avaliação salva ainda.')).toBeTruthy()
    );
    expect(fetchMock.mock.calls[1]).toEqual([
      '/api/ai/agents/agent-a/evaluations/a',
      { method: 'DELETE' },
    ]);
  });

  it('shows consequential configuration differences beyond instructions', async () => {
    const a = { ...entry('a'), snapshot: { agent: { instructions: 'Mesma regra', knowledge_enabled: true, split_messages: true, max_chars_per_message: 400, max_messages_per_turn: 3, skills: ['internal_note'] }, account_instructions: null } };
    const b = { ...entry('b'), snapshot: { agent: { instructions: 'Mesma regra', knowledge_enabled: false, split_messages: false, max_chars_per_message: 500, max_messages_per_turn: 2, skills: [] }, account_instructions: null } };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ evaluations: [a, b] })));
    render(<AgentEvaluationPanel agentId="agent-a" prepared={null} />);
    fireEvent.click(screen.getByText('Ver histórico'));
    await waitFor(() => expect(screen.getAllByLabelText(/Selecionar avaliação/)).toHaveLength(2));
    for (const checkbox of screen.getAllByLabelText(/Selecionar avaliação/)) fireEvent.click(checkbox);
    expect(screen.getAllByText('Base de conhecimento ativada')).toHaveLength(2);
    expect(screen.getAllByText('Dividir resposta em mensagens')).toHaveLength(2);
    expect(screen.getByText('400')).toBeTruthy();
    expect(screen.getByText('500')).toBeTruthy();
  });

  it('does not allow confirming deletion while history is refreshing', async () => {
    let resolveRefresh!: (r: Response) => void;
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ evaluations: [entry('a')] })).mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveRefresh = resolve; })).mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock); render(<AgentEvaluationPanel agentId="agent-a" prepared={null} />);
    fireEvent.click(screen.getByText('Ver histórico'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Excluir avaliação a' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Excluir avaliação a' }));
    fireEvent.click(screen.getByText('Atualizar histórico'));
    expect((screen.getByText('Confirmar exclusão') as HTMLButtonElement).disabled).toBe(true);
    resolveRefresh(Response.json({ evaluations: [entry('a')] }));
    await waitFor(() => expect((screen.getByText('Confirmar exclusão') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText('Confirmar exclusão'));
    await waitFor(() => expect(screen.getByText('Nenhuma avaliação salva ainda.')).toBeTruthy());
  });
});
