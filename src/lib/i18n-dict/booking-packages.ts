// Agenda → Pacotes, the package line and the session in "Fechar conta", and the package rows of the cash register (migration 120).
export const DICT_BOOKING_PACKAGES: Record<string, string> = {
  // Page
  Packages: 'Pacotes',
  Catalog: 'Catálogo',
  'Sell a set of sessions at a fixed price. The client uses one session each time the bill is closed.':
    'Venda um conjunto de sessões por um preço fixo. O cliente usa uma sessão a cada vez que a conta é fechada.',
  'Sell at the counter': 'Vender no balcão',
  'New package': 'Novo pacote',
  'Edit package': 'Editar pacote',
  'No packages yet. Create the first one.': 'Ainda não há pacotes. Crie o primeiro.',
  'No packages yet. Ask an admin to create them.': 'Ainda não há pacotes. Peça a um administrador para criá-los.',
  'Does not expire': 'Não vence',
  'Shown on the booking page': 'Aparece na página de agendamento',
  'Packages sold': 'Pacotes vendidos',
  'Search by client name or phone': 'Buscar pelo nome ou telefone do cliente',
  'No package found for this client.': 'Nenhum pacote encontrado para este cliente.',
  'No packages sold yet.': 'Nenhum pacote vendido ainda.',
  'Pix online': 'Pix online',
  Counter: 'Balcão',
  'Valid for': 'Vale por',
  'Valid until': 'Vale até',
  'Sold on': 'Vendido em',
  'Waiting for payment': 'Aguardando pagamento',
  'Used up': 'Sessões usadas',
  '{service}: {left} of {qty} left': '{service}: restam {left} de {qty}',
  // Cancel
  'Cancel package': 'Cancelar pacote',
  'Keep package': 'Manter pacote',
  'Yes, cancel the package': 'Sim, cancelar o pacote',
  'Tell why the package is being cancelled.': 'Diga por que o pacote está sendo cancelado.',
  'The sessions left stop being valid. The money is returned outside the system: at the counter, or in the Asaas panel for a Pix.':
    'As sessões que sobraram deixam de valer. O dinheiro é devolvido por fora do sistema: no balcão, ou pelo painel do Asaas se foi Pix.',
  'Package cancelled': 'Pacote cancelado',
  // Catalog form
  'Packages already sold keep the name, price and sessions they were sold with.':
    'Pacotes já vendidos mantêm o nome, o preço e as sessões com que foram vendidos.',
  'Name the package.': 'Dê um nome ao pacote.',
  'Type a price of at least R$ 1,00.': 'Digite um preço de pelo menos R$ 1,00.',
  'Validity goes from 1 to 3650 days, or empty for no expiry.': 'A validade vai de 1 a 3650 dias, ou vazia para não vencer.',
  'Choose a service and a quantity from 1 to 100 on every line.': 'Escolha um serviço e uma quantidade de 1 a 100 em cada linha.',
  'Each service can appear only once.': 'Cada serviço pode aparecer uma só vez.',
  'Valid for (days)': 'Validade (dias)',
  Sessions: 'Sessões',
  'Add service': 'Adicionar serviço',
  'Each session is worth': 'Cada sessão vale',
  'Show on the booking page (clients buy with Pix)': 'Mostrar na página de agendamento (o cliente compra com Pix)',
  'Package saved': 'Pacote salvo',
  // Sale
  'Choose the client and the package, and how it was paid.': 'Escolha o cliente e o pacote, e como foi pago.',
  'Choose the client.': 'Escolha o cliente.',
  'Choose the package.': 'Escolha o pacote.',
  Client: 'Cliente',
  Package: 'Pacote',
  'Confirm sale': 'Confirmar venda',
  'Package sold': 'Pacote vendido',
  // Appointment: the package line and the session in "Fechar conta"
  'Package: {name}, {service} {n} of {qty}': 'Pacote: {name}, {service} {n} de {qty}',
  ', valid until {date}': ', vale até {date}',
  'Use 1 session of the package': 'Usar 1 sessão do pacote',
  'Deposit already paid on this appointment — the package session cannot be used here':
    'Sinal já pago neste atendimento — a sessão do pacote não pode ser usada aqui',
  '{n} left': 'restam {n}',
  package: 'pacote',
  // Cash register
  'Packages paid by Pix (Asaas)': 'Pacotes pagos por Pix (Asaas)',
};
