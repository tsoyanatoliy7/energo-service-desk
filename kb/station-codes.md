# Статусы станций из группы Energo-Tech

EnergoBot присылает в группу Energo-Tech сообщения OCPP 1.6 StatusNotification: «Станция EVSE_<коннектор>_energo<id> <место>, EnerGo <номер> прислала статус <статус>» и JSON с полями connectorId, errorCode, status, vendorErrorCode. Внутренний id (energo0087) не совпадает с публичным номером (EnerGo 84): связываем по номеру «EnerGo N».

Service Desk с v9.8 молча записывает эти статусы (таблица station_events, 90 дней) и ничего не пишет в группу. Правила автозаявок — после разбора данных и решения Анатолия.

## Статусы (OCPP 1.6, [точно] по стандарту)
| Статус | Что значит |
|---|---|
| Available | коннектор свободен |
| Preparing | клиент подключил кабель или начал заказ |
| Charging | идёт заряд |
| SuspendedEV / SuspendedEVSE | заряд приостановлен машиной / станцией |
| Finishing | заряд закончен, кабель ещё не вынут |
| Unavailable | коннектор выведен из работы |
| Faulted | ошибка, коннектор не работает |

## Коды ошибок производителя (vendorErrorCode) — [вероятно], подтвердить у Алибека
| Код | Вероятная причина | Что делать |
|---|---|---|
| AcPowerLoss | пропало входное питание (свет) | проверить свет на локации; если массово по району — сети (РЭС), выезд не нужен |
| CCUcommunicationfailure | нет связи с контроллером зарядки внутри станции | удалённая перезагрузка (Алибек); не помогло — выезд |
| EmergencyStop | нажата аварийная кнопка | повернуть кнопку против часовой стрелки (охрана, партнёр, ближайший сотрудник) |

Коды из errorCode по стандарту: ConnectorLockFailure (замок коннектора), EVCommunicationError (нет связи с машиной), GroundFailure (заземление), HighTemperature (перегрев), OverCurrentFailure / OverVoltage / UnderVoltage (ток и напряжение), PowerMeterFailure (счётчик), InternalError, OtherError (смотреть vendorErrorCode).
