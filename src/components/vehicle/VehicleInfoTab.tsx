import AccessibleIcon from "@mui/icons-material/Accessible";
import AcUnitIcon from "@mui/icons-material/AcUnit";
import BusinessIcon from "@mui/icons-material/Business";
import CalendarMonthIcon from "@mui/icons-material/CalendarMonth";
import CommuteIcon from "@mui/icons-material/Commute";
import CreditCardIcon from "@mui/icons-material/CreditCard";
import DirectionsBusIcon from "@mui/icons-material/DirectionsBus";
import PaymentsIcon from "@mui/icons-material/Payments";
import { Alert, Box, List, ListItem, ListItemIcon, ListItemText, Skeleton, Typography, type SvgIconProps } from "@mui/material";
import { Fragment, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { cityGet } from "@/api/client";
import { EVehicle, type VehicleTuple } from "@/api/types";
import { useApi } from "@/api/useApi";
import { isWstVehicleId } from "@/api/wst";
import { parseVehicleId } from "@/lib/transit";

type Props = { city: string; vehicleId: string; brigade: string; routeName?: string; wstAttributes?: string[] };

type Row = [field: string, value: string, Icon: ComponentType<SvgIconProps>];

// "Pojazd" tab: fleet data (phototrans / ilostan) laid out as the original's technical data list.
export const VehicleInfoTab = ({ city, vehicleId, brigade, routeName, wstAttributes = [] }: Props) => {
    const { t } = useTranslation();
    const isWst = isWstVehicleId(vehicleId);
    const { number } = parseVehicleId(vehicleId);
    const { data, error, loading } = useApi(
        isWst ? null : (signal) => cityGet<VehicleTuple>(city, `/vehicles/vehicle/${encodeURIComponent(vehicleId)}`, undefined, signal),
        [city, vehicleId, isWst],
    );

    if (isWst) {
        const brigadeLabel = brigade && routeName && !brigade.startsWith(`${routeName}/`) ? `${routeName}/${brigade}` : brigade || routeName || "";
        const equipmentRows: { key: string; primary: string; secondary: string; Icon: ComponentType<SvgIconProps> }[] = [
            { key: "operator", primary: t("vehicleInformation.operator"), secondary: "WST Wieliczka (Wielicka Spółka Transportowa)", Icon: BusinessIcon },
            ...(brigadeLabel ? [{ key: "brigade", primary: t("vehicleInformation.brigade"), secondary: brigadeLabel, Icon: DirectionsBusIcon }] : []),
            ...(wstAttributes.includes("low_floor")
                ? [{ key: "low_floor", primary: t("vehicleInformation.lowFloorHeader"), secondary: t("vehicleInformation.lowFloorValue"), Icon: AccessibleIcon }]
                : []),
            ...(wstAttributes.includes("ac")
                ? [{ key: "ac", primary: t("vehicleInformation.airConditioning"), secondary: t("global.yes"), Icon: AcUnitIcon }]
                : []),
            ...(wstAttributes.includes("card_payment")
                ? [{ key: "card_payment", primary: t("vehicleInformation.ticketMachineCards"), secondary: t("global.yes"), Icon: CreditCardIcon }]
                : []),
            ...(wstAttributes.includes("cash_payment")
                ? [{ key: "cash_payment", primary: t("vehicleInformation.ticketDriver"), secondary: t("global.yes"), Icon: PaymentsIcon }]
                : []),
        ];
        return (
            <Box>
                <Typography variant="subtitle1" gutterBottom>
                    {t("vehicleInformation.technicalData")}
                </Typography>
                <List sx={{ mb: 2 }}>
                    {equipmentRows.map(({ key, primary, secondary, Icon }) => (
                        <ListItem key={key} dense>
                            <ListItemIcon>
                                <Icon />
                            </ListItemIcon>
                            <ListItemText primary={primary} secondary={secondary} />
                        </ListItem>
                    ))}
                </List>
                <Alert severity="info" sx={{ mt: 2 }}>
                    {t("vehicleInformation.equipmentDisclaimer")}
                </Alert>
            </Box>
        );
    }

    if (loading && !data) {
        return (
            <div>
                {["a", "b", "c"].map((key) => (
                    <Skeleton key={key} animation="wave" variant="text" height={50} width="100%" style={{ marginBottom: 5 }} />
                ))}
            </div>
        );
    }
    if (error || !data) {
        return (
            <Box sx={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
                <h4>{t("vehicleDetails.noVehicleData")}</h4>
            </Box>
        );
    }

    const [brand, ...model] = (data[EVehicle.model] ?? "").split(" ");
    const rows: Row[] = [
        ["brand", brand, CommuteIcon],
        ["brandModel", model.join(" "), CommuteIcon],
        ["productionYear", data[EVehicle.year] ? String(data[EVehicle.year]) : "", CalendarMonthIcon],
        ["operator", data[EVehicle.agency] ?? "", BusinessIcon],
    ];
    const technical = rows.filter(([, value]) => value !== "");

    return (
        <Box>
            <Fragment>
                <Typography variant="subtitle1" gutterBottom>
                    {t("global.vehicleNoShort")} #{number}
                </Typography>
                {technical.length > 0 && (
                    <>
                        <Typography variant="subtitle1" gutterBottom>
                            {t("vehicleInformation.technicalData")}
                        </Typography>
                        <List sx={{ mb: 2 }}>
                            {technical.map(([field, value, Icon]) => (
                                <ListItem key={field} dense>
                                    <ListItemIcon>
                                        <Icon />
                                    </ListItemIcon>
                                    <ListItemText primary={t(`vehicleInformation.${field}`)} secondary={value} />
                                </ListItem>
                            ))}
                        </List>
                    </>
                )}
            </Fragment>
            <Alert severity="info" sx={{ mt: 2 }}>
                {t("vehicleInformation.equipmentDisclaimer")}
            </Alert>
        </Box>
    );
};
