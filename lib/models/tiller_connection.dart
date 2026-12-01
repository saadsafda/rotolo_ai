import 'json.dart';

enum TillerConnectionStatus { connected, partial, unavailable, notConfigured, restricted }

class TillerConnection {
  const TillerConnection(this.status, {this.lastDataDate});

  final TillerConnectionStatus status;
  final DateTime? lastDataDate;

  factory TillerConnection.fromJson(Json json) => TillerConnection(
        switch (json['status']) {
          'connected' => TillerConnectionStatus.connected,
          'partial' => TillerConnectionStatus.partial,
          'unavailable' => TillerConnectionStatus.unavailable,
          'not_configured' => TillerConnectionStatus.notConfigured,
          'restricted' => TillerConnectionStatus.restricted,
          _ => throw const FormatException('Invalid Tiller connection status'),
        },
        lastDataDate: asDate(json['last_data_date']),
      );
}
