// Agenda → Pacotes → Assinaturas and the subscription rows of the cash register (migration 121).
export const DICT_BOOKING_SUBSCRIPTIONS: Record<string, string> = {
  Subscriptions: 'Assinaturas',
  Subscribers: 'Assinantes',
  Plans: 'Planos',
  'A monthly plan gives the client a set of sessions every month it is paid. Sessions do not carry over to the next month.':
    'Um plano mensal dá ao cliente um conjunto de sessões a cada mês pago. As sessões não passam para o mês seguinte.',
  'Sell subscription at the counter': 'Vender assinatura no balcão',
  'New plan': 'Novo plano',
  'Edit plan': 'Editar plano',
  'No plans yet. Create the first one.': 'Ainda não há planos. Crie o primeiro.',
  'No plans yet. Ask an admin to create them.': 'Ainda não há planos. Peça a um administrador para criá-los.',
  'Search subscribers by client name or phone': 'Buscar assinantes pelo nome ou telefone do cliente',
  'No subscription found for this client.': 'Nenhuma assinatura encontrada para este cliente.',
  'No subscriptions yet.': 'Ainda não há assinaturas.',
  'Waiting for the first payment': 'Aguardando o primeiro pagamento',
  Late: 'Em atraso',
  'Cancelled, paid month still valid': 'Cancelada, mês pago ainda vale',
  'Cancellation requested, confirming with Asaas': 'Cancelamento pedido, confirmando com o Asaas',
  'Cancellation requested. Confirming with Asaas.': 'Cancelamento pedido. Confirmando com o Asaas.',
  'Next due date': 'Próximo vencimento',
  'Cancel subscription': 'Cancelar assinatura',
  'Keep subscription': 'Manter assinatura',
  'Yes, cancel the subscription': 'Sim, cancelar a assinatura',
  'Subscription cancelled': 'Assinatura cancelada',
  'Tell why the subscription is being cancelled.': 'Diga por que a assinatura está sendo cancelada.',
  'Charging stops now. The month already paid keeps its sessions until the end. No money is returned by the system.':
    'A cobrança para agora. O mês já pago mantém as sessões até o fim. O sistema não devolve dinheiro.',
  'Subscriptions already sold keep the name, price and sessions they were sold with.':
    'As assinaturas já vendidas mantêm o nome, o preço e as sessões com que foram vendidas.',
  'Choose the client and the plan, and how the first month was paid. The next months are charged by Pix through Asaas.':
    'Escolha o cliente e o plano, e como o primeiro mês foi pago. Os meses seguintes são cobrados por Pix pelo Asaas.',
  'Choose the plan.': 'Escolha o plano.',
  "Type the client's CPF.": 'Digite o CPF do cliente.',
  'Client CPF (needed to charge the next months)': 'CPF do cliente (necessário para cobrar os próximos meses)',
  'How the first month was paid': 'Como o primeiro mês foi pago',
  'Subscription sold': 'Assinatura vendida',
  'Plan saved': 'Plano salvo',
  'Name the plan.': 'Dê um nome ao plano.',
  'Monthly price (R$)': 'Preço mensal (R$)',
  'Sessions per month': 'Sessões por mês',
  'Show on the booking page (clients subscribe with Pix)': 'Mostrar na página de agendamento (clientes assinam com Pix)',
  // Cash register
  'Subscriptions sold': 'Assinaturas vendidas',
  'Subscriptions paid by Pix (Asaas)': 'Assinaturas pagas por Pix (Asaas)',
  "Deposits, Pix packages and Asaas subscription payments go straight to the company's Asaas account and are not part of the counter total.":
    'Sinais, pacotes por Pix e mensalidades pagas pelo Asaas vão direto para a conta Asaas da empresa e não entram no total do balcão.',
};
