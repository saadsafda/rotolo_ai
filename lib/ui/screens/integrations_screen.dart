import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../models/payloads.dart';
import '../../models/report.dart';
import '../../models/tiller_connection.dart';
import '../../state/app_state.dart';
import '../../state/providers.dart';
import '../../state/view_models.dart';
import '../theme.dart';
import '../widgets/kit.dart';

class IntegrationsScreen extends ConsumerWidget {
  const IntegrationsScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(sessionProvider)!;
    final snap = ref.watch(snapshotProvider);
    final repo = ref.watch(repositoryProvider);
    final now = ref.watch(clockProvider)();
    final t = context.t;
    return Column(children: [
      const DetailHeader(title: 'Integrations', fallback: '/more'),
      Expanded(
        child: !user.isOwnerOrAdmin
            ? Padding(
                padding: const EdgeInsets.symmetric(horizontal: 28, vertical: 40),
                child: Column(children: [
                  Icon(Icons.lock_outline_rounded, size: 40, color: t.na),
                  const SizedBox(height: 12),
                  const Text('Permission denied', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
                  const SizedBox(height: 12),
                  Text('Integrations are managed by the owner or an admin. Ask them if a source looks wrong.',
                      textAlign: TextAlign.center, style: TextStyle(fontSize: 14, height: 1.5, color: t.mu)),
                ]),
              )
            : ListView(padding: const EdgeInsets.fromLTRB(20, 4, 20, 28), children: [
                const _TillerConnectionCard(),
                const SizedBox(height: 10),
                ...snap.when<List<Widget>>(
                  loading: () => [const SkeletonView()],
                  error: (_, _) => [const EmptyState(icon: Icons.error_outline_rounded,
                      title: 'Could not load report sources', body: 'Try opening Integrations again.')],
                  data: (s) => [
                    for (final h in sourceHealth(s.latest, now, repo.staleAfterHours)) ...[
                      SurfaceCard(
                        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          _ConnectionHeading(icon: h.icon, name: h.name, subtitle: _account(h.section), status: h.status),
                          const SizedBox(height: 10),
                          Text(
                            h.section.collectedAt == null
                                ? 'No successful collection in the latest report'
                                : 'Last collected · ${whenIn(h.section.collectedAt, now, repo.businessTimezone)}',
                            style: TextStyle(fontSize: 13, color: t.mu),
                          ),
                          for (final w in h.section.warnings) ...[
                            const SizedBox(height: 10),
                            Container(
                              width: double.infinity,
                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                              decoration: BoxDecoration(color: t.was, borderRadius: BorderRadius.circular(10)),
                              child: Text(w.message, style: TextStyle(fontSize: 13, height: 1.45, color: t.tx)),
                            ),
                          ],
                          TextButton.icon(
                            onPressed: () => showToast(context, 'Credentials for ${h.name} are managed in n8n, never in this app.',
                                icon: Icons.shield_outlined),
                            style: TextButton.styleFrom(padding: EdgeInsets.zero, minimumSize: const Size(0, 40)),
                            icon: Icon(Icons.shield_outlined, size: 18, color: t.ac),
                            label: const Text('Manage in secure setup'),
                          ),
                        ]),
                      ),
                      const SizedBox(height: 10),
                    ],
                  ],
                ),
                Text('An administrator manages connection credentials in secure setup.',
                    style: TextStyle(fontSize: 12, height: 1.45, color: t.mu)),
              ]),
      ),
    ]);
  }

  String _account(ReportSection s) {
    if (s.source == SectionSource.emailEvidence) {
      final p = EmailEvidencePayload(s.payload);
      return p.mailbox == null ? 'Mailbox not returned' : '${p.mailbox}${p.mailboxVerified ? ' · verified' : ' · NOT verified'}';
    }
    if (s.source == SectionSource.aiSummary) return 'Report summaries${AiSummary(s.payload).model == null ? '' : ' · ${AiSummary(s.payload).model}'}';
    return 'Workflow ${s.workflowId ?? 'not reported'}';
  }
}

class _TillerConnectionCard extends ConsumerWidget {
  const _TillerConnectionCard();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final check = ref.watch(tillerConnectionProvider);
    final connection = check.isLoading ? null : check.value;
    final status = switch (connection?.status) {
      TillerConnectionStatus.connected => ('Connected', Tone.ok),
      TillerConnectionStatus.partial => ('Partial', Tone.wa),
      TillerConnectionStatus.unavailable => ('Unavailable', Tone.er),
      TillerConnectionStatus.notConfigured => ('Not set up', Tone.na),
      TillerConnectionStatus.restricted => ('Restricted', Tone.na),
      null => check.isLoading ? ('Checking…', Tone.na) : ('Check failed', Tone.er),
    };
    final date = connection?.lastDataDate;
    final detail = switch (connection?.status) {
      TillerConnectionStatus.connected => date == null ? 'The sheet has no dated records yet.' : null,
      TillerConnectionStatus.partial => 'Only one Tiller sheet could be read.',
      TillerConnectionStatus.unavailable => 'The existing Tiller sheet could not be read.',
      TillerConnectionStatus.restricted => 'Your account does not have access to this feed.',
      TillerConnectionStatus.notConfigured => null,
      null => check.isLoading ? null : 'Could not check Tiller right now.',
    };
    final style = TextStyle(fontSize: 13, color: context.t.mu);
    return SurfaceCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        _ConnectionHeading(icon: Icons.account_balance_outlined, name: 'Tiller', subtitle: 'Read-only Google Sheet', status: status),
        if (date != null) ...[
          const SizedBox(height: 10),
          Text('Last data update · ${DateFormat.yMMMd().format(date)}', style: style),
        ],
        if (detail != null) ...[
          const SizedBox(height: 10),
          Text(detail, style: style),
        ],
        if (!check.isLoading && (check.hasError || connection?.status == TillerConnectionStatus.unavailable ||
            connection?.status == TillerConnectionStatus.partial))
          TextButton(onPressed: () => ref.invalidate(tillerConnectionProvider), child: const Text('Check again')),
      ]),
    );
  }
}

class _ConnectionHeading extends StatelessWidget {
  const _ConnectionHeading({required this.icon, required this.name, required this.subtitle, required this.status});

  final IconData icon;
  final String name;
  final String subtitle;
  final (String, Tone) status;

  @override
  Widget build(BuildContext context) {
    final t = context.t;
    return Row(children: [
      Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(color: t.sf2, border: Border.all(color: t.bd), borderRadius: BorderRadius.circular(12)),
        child: Icon(icon, size: 22, color: t.tx),
      ),
      const SizedBox(width: 12),
      Expanded(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(name, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600)),
          Text(subtitle, style: TextStyle(fontSize: 13, color: t.mu)),
        ]),
      ),
      ToneChip(status.$1, status.$2),
    ]);
  }
}
