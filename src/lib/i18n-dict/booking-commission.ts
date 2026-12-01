// Agenda → Comissões, Agenda → Caixa and the commission fields in Settings → professionals (migration 119).
export const DICT_BOOKING_COMMISSION: Record<string, string> = {
  // Settings
  'Commission (%)': 'Comissão (%)',
  'Default percent of this professional. Empty means no commission. Calculated on items minus discount.':
    'Percentual padrão deste profissional. Vazio significa sem comissão. Calculado sobre os itens menos o desconto.',
  'Commission on this service (%)': 'Comissão neste serviço (%)',
  'Empty uses the default percent of the professional': 'Vazio usa o percentual padrão do profissional',
  'The box next to a service is the commission percent on that service. Empty uses the default.':
    'O campo ao lado de cada serviço é a comissão naquele serviço. Vazio usa o percentual padrão.',
  'Commission: 0 to 100, up to two decimals.': 'Comissão: de 0 a 100, com até 2 casas decimais.',
  // Navigation and titles
  'Agenda sections': 'Seções da agenda',
  Commissions: 'Comissões',
  'Cash register': 'Caixa',
  // Commissions
  'How much each professional earned in commission over a period. The value is fixed when the bill is closed: changing the percent later does not change the past.':
    'Quanto cada profissional ganhou de comissão no período. O valor fica fixado quando a conta é fechada: mudar o percentual depois não altera o passado.',
  'Period start': 'Início do período',
  'Period end': 'Fim do período',
  'Base is the items minus the discount (the deposit counts).': 'A base é o valor dos itens menos o desconto (o sinal entra na base).',
  'Only your own commission is shown.': 'Aparece só a sua comissão.',
  'Total commission': 'Comissão total',
  attendance: 'atendimento',
  attendances: 'atendimentos',
  Base: 'Base',
  Commission: 'Comissão',
  'No professional': 'Sem profissional',
  'No closed appointments in this period.': 'Nenhum atendimento fechado neste período.',
  'No commission set': 'Sem comissão',
  Apply: 'Aplicar',
  'Could not load. Try again.': 'Não foi possível carregar. Tente novamente.',
  // Cash register
  'What came in on the day, by payment method, and whether the cash in the drawer matches.':
    'O que entrou no dia, por forma de pagamento, e se o dinheiro da gaveta bate.',
  'Pix (counter)': 'Pix (balcão)',
  'Received at the counter': 'Recebido no balcão',
  'Discounts given': 'Descontos dados',
  'Appointments closed': 'Atendimentos fechados',
  'Deposits paid by Pix (Asaas)': 'Sinais pagos por Pix (Asaas)',
  'Deposits refunded': 'Sinais devolvidos',
  "Deposits go straight to the company's Asaas account and are not part of the counter total.":
    'Os sinais vão direto para a conta do Asaas da empresa e não entram no total do balcão.',
  'Closed appointments of the day': 'Atendimentos fechados do dia',
  'No closed appointments on this day.': 'Nenhum atendimento fechado neste dia.',
  'Check the register': 'Conferir caixa',
  'Opening cash (R$)': 'Troco inicial (R$)',
  'Cash counted in the drawer (R$)': 'Dinheiro contado na gaveta (R$)',
  'Note for this check (optional)': 'Observação desta conferência (opcional)',
  'Cash received today': 'Dinheiro recebido no dia',
  'Expected in the drawer': 'Esperado na gaveta',
  Difference: 'Diferença',
  'Matches exactly': 'Bate certinho',
  'Extra in the drawer': 'Sobra na gaveta',
  'Missing in the drawer': 'Falta na gaveta',
  'Confirm check': 'Confirmar conferência',
  'Checking a day closes it: its bills cannot be reopened until an admin reopens the day.':
    'Conferir fecha o dia: as contas dele não podem ser reabertas até um administrador reabrir o dia.',
  'Register checked': 'Caixa conferido',
  'Register checked and day closed': 'Caixa conferido e dia fechado',
  'Opening cash': 'Troco inicial',
  'Cash counted': 'Dinheiro contado',
  'Reopen day': 'Reabrir dia',
  'Yes, reopen the day': 'Sim, reabrir o dia',
  'Keep checked': 'Manter conferido',
  'Reopen this day? Its bills can be reopened again, and the first check stays in the history.':
    'Reabrir este dia? As contas dele poderão ser reabertas de novo, e a primeira conferência fica no histórico.',
  'Day reopened': 'Dia reaberto',
  'Only admins can see the cash register.': 'Só administradores podem ver o caixa.',
  'Type valid amounts (for example 50,00).': 'Digite valores válidos (por exemplo 50,00).',
  'Previous day': 'Dia anterior',
  'Next day': 'Próximo dia',
}
